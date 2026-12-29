#!/usr/bin/env bash
# IREX-SPH-001 — end-to-end qualification study runner (doc 28 protocol).
#
# For each consumed-window cohort (dev / eval1 / eval2):
#   1. build the dense lifecycles (build-replay-lifecycles.py --per-day 3
#      --seed-step 37 — the frozen corpus convention);
#   2. run the PINNED engine (apg-replay-v2.ts v2.2.0, untouched) for the
#      baselines A,C15,C15R,F6B,F3B,E1 (+ the frozen C15R k-map) at cost
#      scale 1 and 2, dumping per-lifecycle outcomes (zero baseline drift);
#   3. run the SPH-001 study (scripts/apg/sph001-replay.py): DEV grid ->
#      1-SE selection (doc 28 §5), then the single selected config on EVAL1
#      (cs1/cs2 + latency sensitivity) and the one-shot EVAL2 gate run.
#
# Usage: bash scripts/apg/sph001-study.sh <OUT_DIR> <build|engine|study|eval1|eval2>
#   eval1/eval2 require SPH_CONFIG='<json>' (the doc-28 §5 selection).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${1:-/home/z/my-project/scripts/sph001-results}"
STEP="${2:-all}"
DATA="${SPH_DATA_DIR:-/home/z/my-project/scripts/sph-data}"
mkdir -p "$OUT"
cd "$REPO"

POLICIES="A,C15,C15R,F6B,F3B,E1"
C15R_MAP="artifacts/apg/models/c15r/frozen-k-map.json"

run_engine () { # $1 lifecycles (absolute)  $2 tag  $3 cost-scale
  (cd apps/api && npx ts-node --transpile-only -O '{"module":"commonjs"}' \
    scripts/apg-replay-v2.ts \
    --input "$1" \
    --policies "$POLICIES" \
    --c15r-map "$REPO/$C15R_MAP" \
    --cost-scale "$3" \
    --dump-outcomes "$OUT/engine-$2-cs$3-outcomes.jsonl" \
    --summary "$OUT/engine-$2-cs$3-summary.json" \
    > "$OUT/engine-$2-cs$3.log" 2>&1)
  echo "engine $2 cs$3: $(grep -o 'outcome rows: [0-9]*' "$OUT/engine-$2-cs$3.log" | tail -1)"
}

build_cohort () { # $1 dir  $2 tag
  python3 scripts/apg/build-replay-lifecycles.py \
    --data-dir "$DATA/$1" \
    --out "$OUT/$2-lifecycles.jsonl" \
    --per-day 3 --seed-step 37
  echo "$2 lifecycles: $(grep -c '' "$OUT/$2-lifecycles.jsonl")"
}

case "$STEP" in
  build)
    build_cohort dev dev
    build_cohort eval1 eval1
    build_cohort eval2 eval2
    ;;
  engine)
    for tag in dev eval1 eval2; do
      [ -f "$OUT/$tag-lifecycles.jsonl" ] || { echo "missing $tag lifecycles"; exit 1; }
      run_engine "$OUT/$tag-lifecycles.jsonl" "$tag" 1
      run_engine "$OUT/$tag-lifecycles.jsonl" "$tag" 2
    done
    ;;
  study)
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/dev-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-dev-cs1-outcomes.jsonl" \
      --out-dir "$OUT" --label dev --grid
    ;;
  eval1)
    : "${SPH_CONFIG:?SPH_CONFIG='<json>' required (doc-28 §5 selection)}"
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/eval1-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-eval1-cs1-outcomes.jsonl" \
      --out-dir "$OUT" --label eval1 --config "$SPH_CONFIG"
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/eval1-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-eval1-cs2-outcomes.jsonl" \
      --out-dir "$OUT" --label eval1 --cost-scale 2 --config "$SPH_CONFIG"
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/eval1-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-eval1-cs1-outcomes.jsonl" \
      --out-dir "$OUT" --label eval1 --extra-latency-min 1 --config "$SPH_CONFIG"
    ;;
  eval2)
    : "${SPH_CONFIG:?SPH_CONFIG='<json>' required (doc-28 §5 selection)}"
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/eval2-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-eval2-cs1-outcomes.jsonl" \
      --out-dir "$OUT" --label eval2 --config "$SPH_CONFIG"
    python3 scripts/apg/sph001-replay.py \
      --lifecycles "$OUT/eval2-lifecycles.jsonl" \
      --baseline-outcomes "$OUT/engine-eval2-cs2-outcomes.jsonl" \
      --out-dir "$OUT" --label eval2 --cost-scale 2 --config "$SPH_CONFIG"
    ;;
  *)
    echo "usage: sph001-study.sh <OUT_DIR> <build|engine|study|eval1|eval2>" >&2
    exit 2
    ;;
esac
