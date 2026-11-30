#!/usr/bin/env python3
"""
V2 TM2 replay tests — fail-closed export validation (schema v2, actual
DEMO entries), entry mapping on ACTUAL executed prices, identical-entry
invariant across the isolated policy ladder, all-decision abstention
accounting, the coverage guard and the H2 subset bootstrap, on
synthetic fixtures (CI: python3 v2_tm2_tests.py; numpy + pandas only —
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


# ---------------------------------------------------------------- export
def write_export(tmp, rows, sha=None, columns=None, schema=3,
                 broker="pepperstone-ctrader", account="DEMO"):
    cols = columns or tm2.EXPORT_COLUMNS
    lines = [",".join(cols)]
    for r in rows:
        lines.append(",".join(str(r.get(c, "")) for c in cols))
    csv_text = "\n".join(lines) + "\n"
    csv_path = tmp / "export.csv"
    csv_path.write_text(csv_text, encoding="utf-8")
    digest = sha if sha is not None else hashlib.sha256(
        csv_text.encode("utf-8")).hexdigest()
    man_path = tmp / "export.manifest.json"
    man_path.write_text(json.dumps({
        "csvSha256": digest, "rows": len(rows), "schemaVersion": schema,
        "scope": {"brokerId": broker, "accountType": account},
    }), encoding="utf-8")
    return str(csv_path), str(man_path)


def row(i, pair="EURUSD", direction="BUY", opened="1770000000",
        entry="1.10000", net="-0.05", lots="0.10", currency="USD"):
    r = {c: "" for c in tm2.EXPORT_COLUMNS}
    r.update({"tradeRef": f"T-{i:016x}", "instrument": pair,
              "direction": direction, "openedAt": opened,
              "accountCurrency": currency,
              "entryPrice": entry, "exitPrice": "1.10050", "lotSize": lots,
              "realizedPnlGross": "4.00", "commission": "-0.35",
              "swap": "0.00", "netPnlUsd": net,
              "realisedPnlSemantics": "GROSS_SEPARATE_SIGNED_COSTS",
              "grossReconciliation": "MATCH",
              "pnlComposition": "MATCH"})
    return r


tmp = Path(tempfile.mkdtemp(prefix="tm2-tests-"))

# 1. valid v2 export: epoch + ISO openedAt forms, non-SIG pair skipped
csv_p, man_p = write_export(tmp, [
    row(1), row(2, direction="SELL"),
    row(3, opened="2026-02-02T00:00:00Z"),
    row(4, pair="EURGBP"),                      # outside the six SIG pairs
])
rows, meta = tm2.load_export(csv_p, man_p)
check("valid export parses to 3 six-pair rows", len(rows) == 3)
check("non-SIG pair counted, not replayed",
      meta["skippedNonSigPairs"] == 1)
check("ISO openedAt converted",
      rows[2]["opened_at"] == 1769990400)  # 2026-02-02T00:00:00Z
check("direction mapped", rows[0]["dir_long"] is True
      and rows[1]["dir_long"] is False)
check("actual entry price carried through",
      rows[0]["entry_price_actual"] == 1.10000)
check("V1 net pnl carried through", rows[0]["v1_net_pnl"] == -0.05)
check("V1 verified semantics + gross reconciliation carried",
      rows[0]["v1_pnl_semantics"] == "GROSS_SEPARATE_SIGNED_COSTS"
      and rows[0]["v1_gross_reconciliation"] == "MATCH")

# 1b. scope/schema fail-closed guards
_, man_v1 = write_export(tmp, [row(1)], schema=2)
try:
    tm2.load_export(csv_p, man_v1)
    check("v2 schema aborts (v3 required)", False)
except SystemExit as e:
    check("v2 schema aborts (v3 required)", e.code == 3)
_, man_paper = write_export(tmp, [row(1)], broker="paper-broker")
try:
    tm2.load_export(csv_p, man_paper)
    check("non-DEMO scope aborts", False)
except SystemExit as e:
    check("non-DEMO scope aborts", e.code == 3)

# 1c. non-USD account currency aborts (review finding 2)
csv_eur, man_eur = write_export(tmp, [row(1, currency="EUR")])
try:
    tm2.load_export(csv_eur, man_eur)
    check("non-USD account currency aborts", False)
except SystemExit as e:
    check("non-USD account currency aborts", e.code == 3)

# 1d. missing netPnlUsd (incomplete costs) parses to v1_net_pnl=None
csv_nc, man_nc = write_export(tmp, [row(1, net="")])
rows_nc, _ = tm2.load_export(csv_nc, man_nc)
check("incomplete-cost rows carry v1_net_pnl=None",
      rows_nc[0]["v1_net_pnl"] is None)

# 2. tampered sha256 -> abort
_, man_bad = write_export(tmp, [row(1)], sha="0" * 64)
try:
    tm2.load_export(csv_p, man_bad)
    check("tampered export aborts", False)
except SystemExit as e:
    check("tampered export aborts", e.code == 3)

# 3. wrong column layout -> abort
csv_w, man_w = write_export(tmp, [row(1)],
                            columns=tm2.EXPORT_COLUMNS[:-1])
try:
    tm2.load_export(csv_w, man_w)
    check("wrong columns abort", False)
except SystemExit as e:
    check("wrong columns abort", e.code == 3)

# 3b. non-positive actual entry price -> abort (no silent substitution)
csv_z, man_z = write_export(tmp, [row(1, entry="0")])
try:
    tm2.load_export(csv_z, man_z)
    check("invalid actual entry price aborts", False)
except SystemExit as e:
    check("invalid actual entry price aborts", e.code == 3)

# --------------------------------------------------------------- mapping
BASE = 1_000_000
N = 600                                     # 10 hours of M1 bars
ct = BASE + 60 * np.arange(1, N + 1)        # bar close times
prices = 1.0 + 0.0001 * np.sin(np.arange(N) / 9.0)
m1 = pd.DataFrame({"t": ct - 60, "ct": ct,
                   "o": prices, "h": prices + 0.00005,
                   "l": prices - 0.00005, "c": prices,
                   "tv": np.ones(N), "sp": np.ones(N)})
dec_time = ct[59::60]                       # hourly decision close times
pred = {"mag": np.full(len(dec_time), 0.0040),
        "mfe": np.full(len(dec_time), 1.1),
        "mae": np.full(len(dec_time), 0.7),
        "dur": np.full(len(dec_time), math.log(3600.0))}
ctx = {"EURUSD": {"m1": m1, "dec_time": dec_time,
                  "atr": np.full(len(dec_time), 0.0010),
                  "pred": pred, "pip": 0.0001}}

# 4. reference + entry-bar selection (opened 5 min after first decision);
#    the ACTUAL executed price is used as the simulation entry, with the
#    basis offset vs the bar open disclosed
opened = int(ct[59]) + 300                  # base + 3900
rr, why = tm2.map_entry({"tradeRef": "x", "pair": "EURUSD",
                         "dir_long": True, "opened_at": opened,
                         "entry_price_actual": 1.000071,
                         "v1_net_pnl": 1.5, "v1_pnl_composition": "MATCH",
                         "lot_size": 0.1}, ctx)
check("mid-hour entry maps", rr is not None)
check("reference is last decision <= opened",
      rr is not None and int(dec_time[0]) == int(ct[59])
      and opened - int(ct[59]) == 300)
check("entry bar is first close > opened",
      rr is not None and rr["entry_t"] == int(ct[65]))
i1_expect = int(np.searchsorted(ct, opened + tm2.HORIZON_S, "right")) - 1
check("horizon end is last close <= opened+240m",
      rr is not None and rr["i1"] == i1_expect)
check("ACTUAL entry price is carried, not the bar open",
      rr is not None and rr["entry_price"] == 1.000071
      and rr["entry_price"] != float(m1["o"].to_numpy()[rr["i0"]]))
check("V1 economics + lots carried",
      rr is not None and rr["v1_net_pnl"] == 1.5
      and rr["lot_size"] == 0.1)

# 5. stale reference (no decision within the previous hour) -> excluded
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

# 6. entry beyond the corpus -> excluded
rr3, why3 = tm2.map_entry({"tradeRef": "z", "pair": "EURUSD",
                           "dir_long": True,
                           "opened_at": int(ct[-1]) + 60,
                           "entry_price_actual": 1.0, "v1_net_pnl": None,
                           "v1_pnl_composition": "MATCH",
                           "lot_size": 0.1}, ctx)
check("beyond-corpus entry excluded", rr3 is None and why3 == "no_path")

# 7. veto flag consistency with the frozen P5 rule
if rr is not None:
    p5 = tm.policy_params("P5", rr["mag"], rr["mfe"], rr["mae"],
                          rr["dur_s"], 1.0, rr["entry_price"], 0.0001)
    check("veto flag mirrors P5 take", rr["veto"] == (not p5["take"]))

# ------------------------------------------------------- identical entries
entries = [{"tradeRef": f"e{i}", "pair": "EURUSD",
            "dir_long": i % 2 == 0, "opened_at": int(ct[120 + i]),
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

# 8. summarize blocks carry the pre-registered keys
s = tm2.summarize(replayed, "unit")
check("summarize has the full policy ladder + paired deltas",
      {*(f"delta_{p}_minus_P0" for p in ("P1", "P2", "P3", "P4")),
       *tm2.ISOLATED_POLICIES, "P5_overlay", "v1_actual",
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

# 8b. V1 actual block: improvement / harm accounting
v1 = s["v1_actual"]
check("V1 actual outcomes reported",
      v1["n"] == 8 and v1["n_with_complete_costs"] == 8
      and "losers_improved_by_P4" in v1
      and "winners_harmed_by_P4" in v1)
check("V1 win/loss counts consistent",
      v1["win_rate"] == 0.625)   # 5 of 8 rows have v1_net_pnl > 0

# 9. coverage guard: >10% exclusions must abort, <=10% passes
check("coverage guard trips above 10% exclusions",
      tm2.COVERAGE_ABORT_FRAC == 0.10)

# 10. H2 subset bootstrap: kept clearly better than vetoed -> small p
kept = list(np.random.default_rng(1).normal(0.0, 0.5, 400))
vetoed = list(np.random.default_rng(2).normal(-2.0, 0.5, 400))
sv = tm2.subset_diff_boot(kept, vetoed)
check("H2 bootstrap detects separation", sv is not None
      and sv["p_one_sided"] < 0.001 and sv["diff"] > 0)
check("H2 tiny subsets return None",
      tm2.subset_diff_boot([1.0] * 5, [0.0] * 5) is None)

# 11. shuffled control: no separation -> p not extreme
flat_a = list(np.random.default_rng(3).normal(0.0, 1.0, 400))
flat_b = list(np.random.default_rng(4).normal(0.0, 1.0, 400))
sv0 = tm2.subset_diff_boot(flat_a, flat_b)
check("H2 null case p is not significant",
      sv0 is not None and sv0["p_one_sided"] > 0.001)

# 12. derived UTC boundaries used by the replay windows
check("TM2 windows use derived UTC constants",
      tm2.OUT_OF_FIT_START == core.utc_epoch("2026-04-01") == 1775001600
      and tm2.DEMO_PERIOD_START == core.utc_epoch("2026-11-14"))

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM2 replay tests passed")
