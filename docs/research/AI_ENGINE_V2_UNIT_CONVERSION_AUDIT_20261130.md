# AI Engine V2 — Unit-Conversion Audit of the Research Stack (2026-11-30)

**Scope:** operator Priority 3 — after fixing the USDCAD/USDCHF
pip-size defect (0.01 wrongly applied to five-decimal majors,
~100× cost distortion), audit the remaining research stack for the same
class of unit-conversion errors.

## Method

1. **Enumeration.** Every pip / price / USD / point conversion site in
   `apps/api/scripts/research/*.py` was located by pattern (pip size
   lookups, division/multiplication by pip constants, point scales,
   100 000 lot notional).
2. **Dimensional check.** Each site was checked for correct units:
   price → pips (divide by pip size), pips → ATR (divide by ATR-in-pips),
   pips → USD (multiply by pip value), cost → ATR (pips × pip / ATR).
3. **Provenance check.** Each site must source its pip size from the
   single corrected table `core.SIG_PIP_SIZE` (or, for raw tick data,
   the distinct Dukascopy `POINT_SCALE`, which is a different concept —
   bi5 record point scaling — and not a pip size).
4. **Permanent guard.** The audit is now a standing CI test
   (`v2_sig_tests.py` §12): it scans the research modules for hardcoded
   pip literals (0.0001 / 0.01) outside the sanctioned tables and fails
   on any stray occurrence; it also asserts the DEMO exporter's
   `INSTRUMENTS` pip table (cjs) mirrors `SIG_PIP_SIZE` exactly.

## Findings

| Site | Conversion | Verdict |
| --- | --- | --- |
| `v2_tm_engine.simulate_trade` | exit offset → pips → ATR via `cost_fn` pip + `atr/pip` | correct |
| `v2_tm_engine.policy_params` (P5) | predicted magnitude → pips via `entry_price/pip` | correct |
| `v2_sig_stage_a2` H10 | `(out−dec)/pip×dir` gross pips; `(gross−cost)/(atr/pip)` net-ATR | correct |
| `v2_tmd1_run.floored_params` | `rt_pips × pip / atr` → cost in ATR units | correct |
| `v2_tmd1_run` row build | `atr/pip` ATR-in-pips per pair | correct |
| `v2_tm2_run.v1_block` | P4 net pips × `pipValueUsd` × lots → USD | correct |
| `v2_sig_core.pepperstone_cost_pips` | pip value: USD-quote `pip×100 000`; USD-base `pip×100 000/price` | correct (post-fix) |
| `v1_signal_history_export.cjs` | price-implied net P&L: same quote conventions, per-instrument table | correct; tested |
| `hx_dukascopy_altsource.py`, `v2-hx-fresh2-dk-fetch.py` | bi5 tick point scale 1/1000 (JPY) vs 1/100 000 | correct (distinct concept) |

**No further unit-conversion defects found.** All live conversion sites
route through the corrected central table; no stray hardcoded pip
literals exist in the audited modules (enforced going forward by the
CI guard).

## Residual risks, disclosed

- The frozen HX-era `.cjs` research modules (`v2-hx-*.cjs`) were audited
  in their own correction series (PR #846 line) and are outside this
  Python-stack audit; the pip defect class was already corrected and
  regression-tested there where relevant.
- The Dukascopy `POINT_SCALE` remains a hand-written mapping for JPY
  pairs; it is documented, distinct from pip sizes, and exercised by the
  committed alt-source fetcher (currently endpoint-unreachable from the
  research sandbox; resumable).

Research-only. Nothing here feeds execution or production decisions.
