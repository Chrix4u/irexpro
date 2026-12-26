# IREX-ATI-001 (APG-005) R3 — Actual-Trading Analysis Protocol (validated, awaiting authorized data)

**Study:** ATI-001 R3 §4 · **Date:** 2026-12-26 · **Status:** every step of the pipeline is implemented AND validated end-to-end on a representative PostgreSQL 18.1 database; the production run executes the moment authorized data arrives (VPS access per doc 21, or the operator fallback export)

## 1. The three review questions and where each is answered

| Review question | Instrument | Output |
| --- | --- | --- |
| How frequently were losing positions previously profitable? | `ati-actual-trade-forensics.py` (§2 metrics) | per cohort (DEMO/LIVE/POOLED): losers initially-profitable-after-costs count/share, median loser MFE, winner→loser conversion count, time-to-first-net-profit distribution |
| How much profit was surrendered? | same | surrendered-R mean with bootstrap CI95, surrendered share, exit-management opportunity mass vs entry-attributable loss mass (attribution), oracle exit-at-peak upper bound |
| Would C15, F6B or alternative exits have improved realized net returns? | `apg-replay-v2` counterfactuals + `ati1-actual-vs-policy-comparison.py` (new, R3) | paired Δ vs ACTUAL per policy with trade-level AND day-clustered bootstrap CI95, rescued/sacrificed shift matrix, DEMO/LIVE split |

## 2. The exact production run sequence

```bash
# 0) Prerequisite: the R3-corrected read-only role exists
#    (scripts/apg/secure-forensics-export/01-create-readonly-role.sql — doc 17)

# 1) Acquire the export (choose one):
#    a. VPS forced-command channel (doc 21):
ssh -i <assignment-key> irexpro_export@<VPS> export-ati1 2026-11-26 2026-12-27
ssh -i <assignment-key> irexpro_export@<VPS> fetch ati1-actual-2026-11-26_2026-12-27.jsonl \
  > ati1-actual-lifecycles.jsonl
#    b. operator fallback (doc 21 §7):
psql -q "$READONLY_DATABASE_URL" \
  -v from_date="'2026-11-26'" -v to_date="'2026-12-27'" \
  -v out_path=ati1-actual-lifecycles.jsonl \
  -f scripts/apg/ati1-actual-trade-forensics-export.sql
#    window: the most recent 100–500 CLOSED trades (default ~30 days; the
#    operator may direct a specific window — every report stamps it)

# 2) §2 forensics (DEMO and LIVE reported independently):
python3 scripts/apg/ati-actual-trade-forensics.py \
  --input ati1-actual-lifecycles.jsonl --out-dir ati1-actual-forensics
#    emits forensics-report.{json,md} + per-lifecycle-forensics.jsonl
#    (sourceLabel must read ACTUAL; DEMO and LIVE cohort sections must both
#    appear; skips are counted and disclosed, never imputed)

# 3) Counterfactual exits on the SAME lifecycles (frozen engine):
npx ts-node --transpile-only -O '{"module":"commonjs"}' \
  apps/api/scripts/apg-replay-v2.ts \
  --input ati1-actual-lifecycles.jsonl --policies A,C15,F6B \
  --dump-outcomes ati1-actual-policy-outcomes.jsonl \
  --summary ati1-actual-policy-summary.json

# 4) ACTUAL-vs-policy paired comparison (the review's question 3):
python3 scripts/apg/ati1-actual-vs-policy-comparison.py \
  --per-lifecycle ati1-actual-forensics/per-lifecycle-forensics.jsonl \
  --policy-outcomes ati1-actual-policy-outcomes.jsonl \
  --out-md ati1-actual-vs-policy.md --out-json ati1-actual-vs-policy.json
```

Cost model: engine-parity in every step (spread table, 0.2-pip slip, 0.02R
commission, exit leg on every exit — doc 18 §2); sensitivity at 2×/3× is
produced by re-running steps 3–4 with `--cost-scale` if the ACTUAL cohort
shows any policy within CI of zero.

## 3. Cohort and evidence discipline

* DEMO and LIVE are analyzed **independently** at every step (the analyzer
  splits cohorts; the comparison tool splits the paired deltas); POOLED is
  reported for context only.
* The export summary (stderr) is preserved with every run: closed-in-window,
  exported, per-reason skips, DEMO/LIVE counts, candle coverage — the
  missing-data accounting the review required (doc 17 RC-7).
* Nothing is imputed: skipped lifecycles stay skipped and counted; censored
  windows are flagged; the input sha256 stamps every downstream artifact.
* No ACTUAL result promotes anything by itself: the outputs feed the
  pre-registered F6B fresh-window protocol (doc 19) and the model registry
  review; SHADOW stands.

## 4. Interpretation rules (pre-registered)

1. A policy "would have improved realized net returns" on a cohort only if
   its paired mean Δ vs ACTUAL is positive with BOTH the trade-level and the
   day-clustered CI95 excluding zero, on that cohort.
2. The exit-management opportunity mass is an upper bound, not a claim: the
   oracle column bounds what perfect hindsight could add; mechanical policies
   sit strictly below it.
3. Counterfactual semantics are harness semantics (next-open fills, barrier
   fills at the barrier, identical costs): they quantify exit-policy
   differences, not counterfactual history.
4. If the ACTUAL cohort overlaps a previously consumed research window, the
   overlap is disclosed on every artifact (the export stamps accountType and
   dates; the report template carries a window-consumption line).

## 5. Validation performed (R3)

The full sequence was executed against the representative PostgreSQL 18.1
database (full migration chain, deterministic fixture: 24 exportable trades,
DEMO 14 / LIVE 10, all edge cases — evidence `r3-export-run-corrected.log`):

* step 1 → 24 rows, pure JSONL, both output modes byte-identical;
* step 2 → sourceLabel=ACTUAL, DEMO n=14 / LIVE n=9 (one documented
  NO_ORIGINAL_SL_TP skip), full §2 metric set including the losers-previously-
  profitable share (6/9 DEMO initially-profitable losers on the fixture) and
  surrendered-R with CI95;
* step 3 → the frozen engine consumed the export (policies A/C15/F6B ran to
  completion);
* step 4 → paired Δ + shift matrix + DEMO/LIVE split produced
  (fixture numbers are synthetic; they prove the machinery, not the market).

The gap between "validated" and "answered" is exactly the authorized data:
with the VPS package accepted (doc 21) or the fallback export run by the
operator, production answers to all three review questions are a single
execution of §2 away.
