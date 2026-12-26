#!/usr/bin/env bash
# IREX-ATI-001 R3 §2 — full cost-sensitivity matrix (normal / doubled / stressed).
#
# Recalculates EVERY strategy family under IDENTICAL transaction-cost
# assumptions at cost scales 1x (normal), 2x (doubled) and 3x (stressed):
#   APG frozen engine  : A (deployed ladder), C15, F6B
#   ATI harness        : MPH, ATH, PST, ISS, ISS_COUNTER
# on BOTH evaluation windows:
#   EVAL (n=45, 2026-12-21..24, MHPE-out-of-sample)
#   DEV  (n=364, 2026-11-16..12-18, MHPE in-sample — diagnostics only)
#
# Cost model (identical in both engines, scale-multiplied linearly):
#   spread table {EURUSD .6, GBPUSD .9, USDJPY .7, AUDUSD .8, USDCAD 1.0,
#                 USDCHF 1.1}, exit slippage 0.2 pips, commission 0.02R,
#   exit leg on every exit; counter entries pay the half-spread entry leg.
#
# Usage: bash scripts/apg/ati1-r3-cost-matrix.sh <outdir>   (from repo root)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${1:?usage: ati1-r3-cost-matrix.sh <outdir>}"
mkdir -p "$OUT"

EVAL=/home/z/my-project/scripts/ati1/eval-lifecycles.jsonl
DEV=/home/z/my-project/scripts/apg2-oos-lifecycles.jsonl
CORPUS=/home/z/my-project/scripts/ati-corpus
ARTIFACTS="$REPO/artifacts/ati/models/mhpe"
TSNODE="$REPO/apps/api/node_modules/ts-node/dist/bin.js"
run_ts() { node "$TSNODE" --transpile-only -O '{"module":"commonjs"}' "$@"; }

for CS in 1 2 3; do
  for W in eval dev; do
    IN="$EVAL"; [ "$W" = dev ] && IN="$DEV"
    echo "== ATI   $W cs=$CS =="
    run_ts "$REPO/apps/api/scripts/ati-replay.ts" \
      --lifecycles "$IN" --corpus-dir "$CORPUS" --artifacts-dir "$ARTIFACTS" \
      --out-dir "$OUT/ati-$W-cs$CS" --cost-scale "$CS" | tail -6
    echo "== APG   $W cs=$CS =="
    run_ts "$REPO/apps/api/scripts/apg-replay-v2.ts" \
      --input "$IN" --policies A,C15,F6B --cost-scale "$CS" \
      --dump-outcomes "$OUT/apg-$W-cs$CS-outcomes.jsonl" \
      --summary "$OUT/apg-$W-cs$CS-summary.json" | tail -5
  done
done
echo "all 12 runs complete -> $OUT"
