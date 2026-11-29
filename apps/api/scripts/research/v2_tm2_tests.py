#!/usr/bin/env python3
"""
V2 TM2 replay tests — fail-closed export validation, entry mapping,
identical-entry invariant and the H3 subset bootstrap, on synthetic
fixtures (CI: python3 v2_tm2_tests.py; numpy + pandas only — no real
export, corpus or models required).
"""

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
def write_export(tmp, rows, sha=None, columns=None):
    cols = columns or tm2.EXPORT_COLUMNS
    lines = [",".join(cols)]
    for r in rows:
        lines.append(",".join(str(r.get(c, "")) for c in cols))
    csv_text = "\n".join(lines) + "\n"
    csv_path = tmp / "export.csv"
    csv_path.write_text(csv_text, encoding="utf-8")
    import hashlib
    digest = sha if sha is not None else hashlib.sha256(
        csv_text.encode("utf-8")).hexdigest()
    man_path = tmp / "export.manifest.json"
    man_path.write_text(json.dumps({"csvSha256": digest, "rows": len(rows)}),
                        encoding="utf-8")
    return str(csv_path), str(man_path)


def row(i, pair="EURUSD", direction="BUY", opened="1770000000"):
    r = {c: "" for c in tm2.EXPORT_COLUMNS}
    r.update({"tradeId": f"t{i}", "instrument": pair,
              "direction": direction, "openedAt": opened})
    return r


tmp = Path(tempfile.mkdtemp(prefix="tm2-tests-"))

# 1. valid export: epoch + ISO openedAt forms, non-SIG pair skipped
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

# 4. reference + entry-bar selection (opened 5 min after first decision)
opened = int(ct[59]) + 300                  # base + 3900
rr, why = tm2.map_entry({"tradeId": "x", "pair": "EURUSD",
                         "dir_long": True, "opened_at": opened}, ctx)
check("mid-hour entry maps", rr is not None)
check("reference is last decision <= opened",
      rr is not None and int(dec_time[0]) == int(ct[59])
      and opened - int(ct[59]) == 300)
check("entry bar is first close > opened",
      rr is not None and rr["entry_t"] == int(ct[65]))
i1_expect = int(np.searchsorted(ct, opened + tm2.HORIZON_S, "right")) - 1
check("horizon end is last close <= opened+240m",
      rr is not None and rr["i1"] == i1_expect)

# 5. stale reference (no decision within the previous hour) -> excluded
opened_stale = int(ct[59]) + 7200           # decisions exist, but check gap
ctx_gap = {"EURUSD": {"m1": m1, "dec_time": np.array([dec_time[0]]),
                      "atr": np.full(1, 0.0010), "pred": pred,
                      "pip": 0.0001}}
rr2, why2 = tm2.map_entry({"tradeId": "y", "pair": "EURUSD",
                           "dir_long": True, "opened_at": opened_stale},
                          ctx_gap)
check("stale reference excluded", rr2 is None and why2 == "stale_reference")

# 6. entry beyond the corpus -> excluded
rr3, why3 = tm2.map_entry({"tradeId": "z", "pair": "EURUSD",
                           "dir_long": True, "opened_at": int(ct[-1]) + 60},
                          ctx)
check("beyond-corpus entry excluded", rr3 is None and why3 == "no_path")

# 7. veto flag consistency with the frozen P5 rule
if rr is not None:
    p5 = tm.policy_params("P5", rr["mag"], rr["mfe"], rr["mae"],
                          rr["dur_s"], 1.0, rr["entry_price"], 0.0001)
    check("veto flag mirrors P5 take", rr["veto"] == (not p5["take"]))

# ------------------------------------------------------- identical entries
entries = [{"tradeId": f"e{i}", "pair": "EURUSD",
            "dir_long": i % 2 == 0, "opened_at": int(ct[120 + i])}
           for i in range(8)]
replayed, excluded = tm2.replay_all(entries, ctx)
check("all synthetic entries replay", len(replayed) == 8 and not excluded)
check("identical-entry invariant (P0/P4 same entry bar/price)",
      all(r["P0"]["entry_time"] == r["P4"]["entry_time"]
          and r["P0"]["net_atr"] == r["P0"]["net_atr"] for r in replayed))
check("P4 stop distance is the clipped MAE bracket",
      all(abs(r["P4"]["stop_atr"]
              - min(2.0, max(0.5, r["mae"]))) < 1e-12 for r in replayed))
check("P0 stop distance is 1.0 ATR",
      all(r["P0"]["stop_atr"] == 1.0 for r in replayed))

# 8. summarize blocks carry the pre-registered keys
s = tm2.summarize(replayed, "unit")
check("summarize has both policy blocks + paired delta",
      {"P0", "P4", "delta_P4_minus_P0", "P5_overlay",
       "portfolio_P0", "portfolio_P4"} <= set(s))
check("paired delta matches mean difference",
      abs(s["delta_P4_minus_P0"]["diff"]
          - (s["P4"]["mean_net_atr"] - s["P0"]["mean_net_atr"])) < 1e-9)

# 9. H3 subset bootstrap: kept clearly better than vetoed -> small p
kept = list(np.random.default_rng(1).normal(0.0, 0.5, 400))
vetoed = list(np.random.default_rng(2).normal(-2.0, 0.5, 400))
sv = tm2.subset_diff_boot(kept, vetoed)
check("H3 bootstrap detects separation", sv is not None
      and sv["p_one_sided"] < 0.001 and sv["diff"] > 0)
check("H3 tiny subsets return None",
      tm2.subset_diff_boot([1.0] * 5, [0.0] * 5) is None)

# 10. shuffled control: no separation -> p not extreme
flat_a = list(np.random.default_rng(3).normal(0.0, 1.0, 400))
flat_b = list(np.random.default_rng(4).normal(0.0, 1.0, 400))
sv0 = tm2.subset_diff_boot(flat_a, flat_b)
check("H3 null case p is not significant",
      sv0 is not None and sv0["p_one_sided"] > 0.001)

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM2 replay tests passed")
