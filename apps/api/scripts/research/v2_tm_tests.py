#!/usr/bin/env python3
"""
V2 TM engine tests — simulator truth tables on synthetic M1 paths
(CI: python3 v2_tm_tests.py; dependency-light: numpy + pandas only).

Includes the permanent regressions for the 2026-11-30 review findings:
derived UTC windows (finding 1), event-time portfolio accounting with
no future-equity leakage (finding 2), executable-price trailing/SL
booking (finding 3) and all-decision abstention accounting (finding 6).
"""

import sys

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def mk_m1(o, h=None, l=None, c=None):
    n = len(o)
    h = h if h is not None else o
    l = l if l is not None else o
    c = c if c is not None else o
    return pd.DataFrame({"t": np.arange(n) * 60,
                         "ct": np.arange(n) * 60 + 60,
                         "o": o, "h": h, "l": l, "c": c,
                         "tv": np.ones(n), "sp": np.ones(n)})


ATR = 0.0010


def cost_fn(e, et, xt):
    return {"pip": 0.0001, "roundTripPips": 1.0, "financingPips": 0.0}


# 1. P0 rising path -> TP at +1 ATR
prices = np.linspace(1.0, 1.0012, 12)
m1 = mk_m1(prices, prices + 0.0002, prices - 0.0002, prices)
p0 = tm.policy_params("P0", 0, 0, 0, 1e9, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1, 1, 11, True, ATR, p0, cost_fn, 60)
check("P0 rising exits TP", tr["reason"] == "tp")
check("P0 TP gross ~ +1 ATR", abs(tr["gross_atr"] - 1.0) < 1e-9)

# 2. P0 falling path -> SL at -1 ATR
m1d = mk_m1(prices, prices + 0.0002, prices - 0.0002, prices)
m1d[["o", "h", "l", "c"]] = m1d[["o", "h", "l", "c"]].iloc[::-1].values
tr = tm.simulate_trade(m1d, 1, 11, True, ATR, p0, cost_fn, 60)
check("P0 falling exits SL", tr["reason"] == "sl")
check("P0 SL gross ~ -1 ATR", abs(tr["gross_atr"] + 1.0) < 1e-9)

# 3. same-bar SL+TP -> conservative SL
both = np.array([1.0] + [1.0016] * 3 + [1.0] * 8)  # +0.0003 high, -0.0003 low
m1b = mk_m1(both, both + 0.0007, both - 0.0007, both)
tr = tm.simulate_trade(m1b, 1, 11, True, ATR, p0, cost_fn, 60)
check("same-bar SL+TP -> SL (conservative)", tr["reason"] == "sl")

# ── review finding 5 (2026-11-30): intraminute actual fills never use
#    pre-fill OHLC extremes from the containing bar ─────────────────────
# The entry bar (i0=1) OPENs at 1.0016 and LOWs at 1.0016-0.0007 =
# 1.0009 — 0.0007 BELOW the actual fill at 1.0016+0.0003 = 1.0019...
# construct precisely: bar open 1.0016, low pierces the long's stop
# (entry - 0.0010), but the bar CLOSE recovers above the stop. With a
# mid-bar actual fill, that low may pre-date the fill.
imo = np.array([1.0, 1.0016, 1.0017, 1.0018, 1.0019] + [1.0019] * 6)
imh = np.array([1.0, 1.0018, 1.0019, 1.0020, 1.0021] + [1.0021] * 6)
iml = np.array([1.0, 1.0004, 1.0014, 1.0015, 1.0016] + [1.0016] * 6)
imc = np.array([1.0, 1.0017, 1.0016, 1.0017, 1.0018] + [1.0018] * 6)
m1im = mk_m1(imo, imh, iml, imc)
entry_actual = 1.0018  # mid-bar fill (bar opens at 1.0016)

# bar-open parity (entry_price=None): the full entry bar is post-entry
# -> the 1.0004 low (0.0014 below the 1.0016 open) triggers the 1-ATR
# stop on the entry bar itself
tr_bar = tm.simulate_trade(m1im, 1, 10, True, ATR, p0, cost_fn, 60)
check("bar-open entry still books the entry-bar stop (parity)",
      tr_bar["reason"] == "sl" and tr_bar["entry_path_basis"] == "bar_open"
      and tr_bar["ambiguous_entry_bar"] is False)

# intraminute actual fill: the entry bar is represented by its CLOSE
# only -> the pre-fill-looking low no longer books the stop; the trade
# survives to the next bars' path (which stay above the stop)
tr_im = tm.simulate_trade(m1im, 1, 10, True, ATR, p0, cost_fn, 60,
                          entry_price=entry_actual)
check("intraminute fill ignores pre-fill entry-bar extremes",
      tr_im["reason"] != "sl" or tr_im["bars_held"] > 1)
check("intraminute entry-bar basis disclosed",
      tr_im["entry_path_basis"] == "actual_close_only"
      and abs(tr_im["entry_basis_offset"]
              - (entry_actual - float(imo[1]))) < 1e-12)
check("entry-bar extreme crossing a barrier is flagged ambiguous",
      tr_im["ambiguous_entry_bar"] is True)

# tick path for the entry bar: a post-fill dip below the stop IS
# attributable — the stop books from ticks, no ambiguity
ticks_dip = np.array([1.0018, 1.0014, 1.0005, 1.0015, 1.0017])
tr_tick = tm.simulate_trade(m1im, 1, 10, True, ATR, p0, cost_fn, 60,
                            entry_price=entry_actual,
                            entry_tick_path=ticks_dip)
check("tick path resolves the entry bar: stop books post-fill",
      tr_tick["reason"] == "sl" and tr_tick["entry_path_basis"] == "tick"
      and tr_tick["ambiguous_entry_bar"] is False)

# close-beyond-stop on the intraminute entry bar: booked at the worse
# of stop level and observed close (gap-safe), never the pre-fill open
imo2 = np.array([1.0, 1.0016] + [1.0013] * 9)
imh2 = np.array([1.0, 1.0018] + [1.0014] * 9)
iml2 = np.array([1.0, 1.0002] + [1.0011] * 9)
imc2 = np.array([1.0, 1.0003] + [1.0012] * 9)
m1cb = mk_m1(imo2, imh2, iml2, imc2)
tr_cb = tm.simulate_trade(m1cb, 1, 10, True, ATR, p0, cost_fn, 60,
                          entry_price=1.0018)
check("close-based entry-bar stop fills at worse of stop/close",
      tr_cb["reason"] == "sl"
      and abs(tr_cb["gross_atr"] - (1.0003 - 1.0018) / ATR) < 1e-9)

# 4. P3 trailing: spike then fade -> trail exit booked at the OBSERVED
# CLOSE of the trigger bar (executable price), never the ideal level
spike = np.array([1.0, 1.0005, 1.0012, 1.0010, 1.0006, 1.0002, 0.9998]
                 + [1.0] * 5)
m1s = mk_m1(spike, spike + 0.0001, spike - 0.0001, spike)
p3 = tm.policy_params("P3", 0.0, 1.2, 0.4, 1e9, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1s, 1, 11, True, ATR, p3, cost_fn, 60)
check("P3 spike-fade exits trail", tr["reason"] == "trail")
check("P3 trail books the executable close (0.50 ATR)",
      abs(tr["gross_atr"] - 0.50) < 1e-6)
check("P3 trail never books above the ideal level (0.55 ATR)",
      tr["gross_atr"] <= 0.55 + 1e-12)

# 4b. trailing across a GAP: the fade bar's close jumps straight
# through the ideal trailing level (but stays above the stop) — the
# executable close is booked, worse than the ideal level
gap_path = np.array([1.0, 1.0005, 1.0012, 1.0011, 1.0008] + [1.0008] * 7)
m1g = mk_m1(gap_path, gap_path + 0.0001, gap_path - 0.0001, gap_path)
tr = tm.simulate_trade(m1g, 1, 11, True, ATR, p3, cost_fn, 60)
check("gap trail exits at the gapped close, not the ideal level",
      tr["reason"] == "trail" and abs(tr["gross_atr"] - 0.30) < 1e-6
      and tr["gross_atr"] < 0.55 - 1e-6)

# 4c. stop-loss GAP-THROUGH: the SL trigger bar opens beyond the stop —
# fill at that open, worse than the stop level
gap_sl = np.array([1.0, 1.0004, 0.9960] + [0.9960] * 9)
m1gs = mk_m1(gap_sl, gap_sl + 0.0002, gap_sl - 0.0002, gap_sl)
tr = tm.simulate_trade(m1gs, 1, 11, True, ATR, p0, cost_fn, 60)
check("gap SL fills at the gapped open (worse than -1 ATR)",
      tr["reason"] == "sl" and abs(tr["gross_atr"]
                                   - (0.9960 - 1.0004) / ATR) < 1e-6)
# short-side symmetry for the gap-through (entry is bar1 = 0.9996)
gap_sl_s = np.array([1.0, 0.9996, 1.0040] + [1.0040] * 9)
m1gss = mk_m1(gap_sl_s, gap_sl_s + 0.0002, gap_sl_s - 0.0002, gap_sl_s)
tr = tm.simulate_trade(m1gss, 1, 11, False, ATR, p0, cost_fn, 60)
check("short gap SL fills at the gapped open",
      tr["reason"] == "sl" and abs(tr["gross_atr"]
                                   - (0.9996 - 1.0040) / ATR) < 1e-6)

# 4d. actual entry-price override: barriers are measured from the ACTUAL
# fill, not the bar open, and the basis offset is reported
tr_a = tm.simulate_trade(m1s, 1, 11, True, ATR, p3, cost_fn, 60,
                         entry_price=1.0008)
check("entry override is used and disclosed",
      tr_a["entry_price"] == 1.0008 and tr_a["entry_bar_open"] == 1.0005
      and abs(tr_a["entry_basis_offset"] - 0.0003) < 1e-12)

# 5. P2 duration time-exit on a flat path (no barrier touches); the
# duration label convention runs from the DECISION time, so a 120 s
# hold limit with entry one bar after the decision yields ~60 s held
flat = np.full(12, 1.0)
m1f = mk_m1(flat, flat + 0.0002, flat - 0.0002, flat)
p2 = tm.policy_params("P2", 0, 1.0, 1.0, 120 / 1.25, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1f, 1, 11, True, ATR, p2, cost_fn, 60)
check("P2 flat path time exit", tr["reason"] == "time")
check("P2 exit at dec_time + 120 s (hold ~60 s)", 50 <= tr["hold_s"] <= 70)

# 6. P5 cost filter: predicted magnitude below 3x RT cost -> skipped
p5_take = tm.policy_params("P5", 0.0050, 1.0, 1.0, 1e5, 1.0, 1.0, 0.0001)
p5_skip = tm.policy_params("P5", 0.0001, 1.0, 1.0, 1e5, 1.0, 1.0, 0.0001)
check("P5 takes plausibly-profitable magnitude", p5_take["take"] is True)
check("P5 skips cost-dominated dead zone", p5_skip["take"] is False)

# 7. short-side symmetry: falling path short -> TP
tr = tm.simulate_trade(m1d, 1, 11, False, ATR, p0, cost_fn, 60)
check("P0 short falling exits TP", tr["reason"] == "tp")
check("P0 short TP gross ~ +1 ATR", abs(tr["gross_atr"] - 1.0) < 1e-9)

# 8. portfolio accounting: one win one loss at 1% risk; sequential
#    (non-overlapping) sizing still compounds through entry equity
trades = [
    {"pair": "X", "entry_time": 0, "exit_time": 10,
     "net_atr": 1.0, "stop_atr": 1.0},
    {"pair": "X", "entry_time": 20, "exit_time": 30,
     "net_atr": -1.0, "stop_atr": 1.0},
]
port = tm.portfolio(trades)
check("portfolio equity ~1.0", abs(port["final_equity"] - 1.0 * 1.01 * 0.99)
      < 1e-9)
check("portfolio profit factor reflects monetary sizing",
      abs(port["profit_factor"] - 0.01 / 0.0101) < 1e-9)
check("portfolio reports event-time basis + exposure fields",
      port["max_concurrent_positions"] == 1
      and abs(port["max_risk_exposure_ratio"] - 0.01) < 1e-12
      and port["insolvency"] is False)

# 8a. review finding 1 (2026-11-30): OVERLAPPING trades lock monetary
#     P&L at entry and settle BY ADDITION — two trades entered at
#     equity 100 each earning +10% yield 120, NOT the compounded 121
overlap = [
    {"pair": "A", "entry_time": 0, "exit_time": 100,
     "net_atr": 1.0, "stop_atr": 1.0},
    {"pair": "B", "entry_time": 10, "exit_time": 110,
     "net_atr": 1.0, "stop_atr": 1.0},
]
port_ov = tm.portfolio(overlap, risk_frac=0.10, start_equity=100.0)
check("overlapping +10% trades settle additively to 120 (not 121)",
      abs(port_ov["final_equity"] - 120.0) < 1e-9
      and abs(port_ov["final_equity"] - 121.0) > 0.9)
check("both overlapping trades locked against the same entry equity",
      port_ov["settlement_events"][0][1] == 110.0
      and port_ov["settlement_events"][1][1] == 120.0)
check("risk exposure is monetary vs current equity (sums the overlap)",
      abs(port_ov["max_risk_exposure_ratio"] - 0.20) < 1e-9)

# 8b. NO FUTURE-EQUITY LEAKAGE (review finding 2): the settlement
# curve must book P&L in EXIT order at the moment it realizes — B's
# settlement (t=60) reflects ONLY B; A's win is still unrealized then.
# Under additive settlement both trades locked at the same entry
# equity 1.0, so the final equity is exactly 1.0 (review finding 1).
seq_trades = [
    {"pair": "A", "entry_time": 0, "exit_time": 100,
     "net_atr": 1.0, "stop_atr": 1.0},    # +1% of entry equity (t=100)
    {"pair": "B", "entry_time": 50, "exit_time": 60,
     "net_atr": -1.0, "stop_atr": 1.0},   # -1% of entry equity (t=60)
]
port_seq = tm.portfolio(seq_trades)
check("settlement curve is exit-ordered, realized-only",
      port_seq["settlement_events"] == [[60, 0.99], [100, 1.0]])
check("no future realized-equity leakage at B's entry",
      port_seq["settlement_events"][0][1] == 0.99)
check("cross-pair overlap tracked as concurrent exposure",
      port_seq["max_concurrent_positions"] == 2)
check("final equity is additive over the overlap (exactly 1.0)",
      abs(port_seq["final_equity"] - 1.0) < 1e-9)
check("overlap risk exposure is the monetary sum (2% of equity)",
      abs(port_seq["max_risk_exposure_ratio"] - 0.02) < 1e-9)

# 8c. insolvency masking: under entry-ordered compounding a big OPEN
# winner would mask a real realized ruin; event-time accounting books
# the ruin when it happens and unbooks later entries
mask = [
    {"pair": "A", "entry_time": 0, "exit_time": 100,
     "net_atr": 1.0, "stop_atr": 1.0},     # big OPEN winner at t<100
    {"pair": "B", "entry_time": 10, "exit_time": 20,
     "net_atr": -300.0, "stop_atr": 1.0},  # realized ruin at t=20
    {"pair": "C", "entry_time": 30, "exit_time": 40,
     "net_atr": 5.0, "stop_atr": 1.0},     # must be unbooked (insolvent)
]
port_m = tm.portfolio(mask)
check("realized ruin not masked by an open future winner",
      port_m["insolvency"] is True
      and port_m["unbooked_after_insolvency"] == 1
      and port_m["final_equity"] <= 0)

# 8d. explicit insolvency: a -200R trade wipes the account; the rest is
# unbooked and reported
ruin = [
    {"pair": "A", "entry_time": 0, "exit_time": 10,
     "net_atr": -300.0, "stop_atr": 1.0},
    {"pair": "B", "entry_time": 20, "exit_time": 30,
     "net_atr": 5.0, "stop_atr": 1.0},
]
port_r = tm.portfolio(ruin)
check("insolvency halts the portfolio and counts unbooked trades",
      port_r["insolvency"] is True and port_r["final_equity"] <= 0
      and port_r["unbooked_after_insolvency"] == 1)

# 8e. all-decision abstention accounting: take=False entries are
# counted as abstentions and never booked
with_abst = [
    {"pair": "A", "entry_time": 0, "exit_time": 10,
     "net_atr": 1.0, "stop_atr": 1.0},
    {"pair": "B", "entry_time": 1, "exit_time": 2,
     "net_atr": 100.0, "stop_atr": 1.0, "take": False},
]
port_ab = tm.portfolio(with_abst)
check("abstentions counted, never booked",
      port_ab["taken"] == 1 and port_ab["abstentions"] == 1
      and abs(port_ab["final_equity"] - 1.01) < 1e-12)

# 9. concurrency cap: overlapping same-pair trade skipped
trades.append({"pair": "X", "entry_time": 5, "exit_time": 8,
               "net_atr": 5.0, "stop_atr": 1.0})
port2 = tm.portfolio(trades)
check("overlap skipped (taken=2)", port2["taken"] == 2)

# 10. financing: crossing 22:00 UTC adds financing pips
cst = core.pepperstone_cost_pips("EURUSD", 1.08, entry_time=1700000000,
                                 exit_time=1700090000)
check("financing applied across 22:00 line", cst["financingPips"] > 0)

# ── review finding 1: derived UTC window constants ─────────────────────
check("derived UTC epoch: 2026-04-01T00:00Z == 1775001600",
      core.utc_epoch("2026-04-01") == 1775001600)
check("derived UTC epoch: 2026-11-01T00:00Z == 1793491200",
      core.utc_epoch("2026-11-01") == 1793491200)
check("derived UTC epoch: 2026-01-01T00:00Z == 1767225600",
      core.utc_epoch("2026-01-01") == 1767225600)
check("the hand-typed defective constants are rejected",
      1775107200 != core.utc_epoch("2026-04-01")
      and 1793577600 != core.utc_epoch("2026-11-01"))
win = core.tm_windows()
check("TM windows are the documented UTC boundaries",
      win["test"] == (1767225600, 1775001600)
      and win["beyond"] == (1775001600, 1793491200))
check("TM windows are contiguous",
      win["test"][1] == win["beyond"][0])
check("outcome availability bound subtracts the horizon",
      core.outcome_availability_bound([1000, 2000, 3000], 240 * 60)
      == 3000 - 240 * 60)

# ── corpus/dataset alignment guard (2026-11-30 corpus-loss incident) ──
guard_m1 = pd.DataFrame({"ct": np.arange(1, 11) * 60})
guard_ok = {"L240_dec_idx": np.array([0, 4, 9]),
            "L240_dec_time": np.array([60, 300, 600])}
try:
    core.verify_corpus_alignment(guard_m1, guard_ok, "TEST")
    check("alignment guard passes a matched corpus", True)
except SystemExit:
    check("alignment guard passes a matched corpus", False)

guard_idx = {"L240_dec_idx": np.array([0, 10]),
             "L240_dec_time": np.array([60, 660])}
try:
    core.verify_corpus_alignment(guard_m1, guard_idx, "TEST")
    check("alignment guard aborts on index overrun", False)
except SystemExit as e:
    check("alignment guard aborts on index overrun",
          "CORPUS_DATASET_MISALIGNED" in str(e))

guard_shift = {"L240_dec_idx": np.array([0, 4, 9]),
               "L240_dec_time": np.array([60, 300, 9999])}
try:
    core.verify_corpus_alignment(guard_m1, guard_shift, "TEST")
    check("alignment guard aborts on time mismatch", False)
except SystemExit as e:
    check("alignment guard aborts on time mismatch",
          "CORPUS_DATASET_MISALIGNED" in str(e))

# ── cost/pip conversions across ALL six instruments (audit item) ──────
for pair, price in (("EURUSD", 1.08), ("GBPUSD", 1.27), ("AUDUSD", 0.65),
                    ("USDJPY", 152.0), ("USDCAD", 1.36), ("USDCHF", 0.88)):
    cst = core.pepperstone_cost_pips(pair, price)
    rt = cst["roundTripPips"]
    check(f"{pair}: round-trip cost plausible (1..30 pips), got {rt:.2f}",
          1.0 <= rt <= 30.0)
for pair in ("USDCAD", "USDCHF"):
    cst = core.pepperstone_cost_pips(pair, 1.36 if pair == "USDCAD" else 0.88)
    check(f"{pair} pip-value regression (10/price, NOT 1000/price)",
          abs(cst["pipValueUsd"] - 10.0 / (1.36 if pair == "USDCAD"
                                           else 0.88)) < 1e-9)
cstj = core.pepperstone_cost_pips("USDJPY", 152.0)
check("USDJPY pip value 1000/price", abs(cstj["pipValueUsd"]
                                         - 1000.0 / 152.0) < 1e-9)

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM engine tests passed")
