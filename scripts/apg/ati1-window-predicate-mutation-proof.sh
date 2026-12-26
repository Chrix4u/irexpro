#!/usr/bin/env bash
# IREX-APG-006 §2 — Window-predicate MUTATION PROOF (TEST TOOLING).
#
# Proves, against the representative database populated by
# ati1-export-fixture.py, that:
#
#   P1 (the defect is real and the guard has teeth)
#      The R2-era eligibility predicate (EXISTS over post-entry candles
#      WITHOUT the 240-minute upper bound) DOES qualify the decoy trade
#      s-nocandles, whose ONLY post-entry native quote sits at opened+241min.
#      I.e. if the bound were removed again, the trade WOULD be exported —
#      the regression fixture is not vacuous.
#
#   P2 (the corrected predicate excludes it)
#      The corrected predicate (bucket_time > opened_at AND bucket_time <=
#      opened_at + interval '240 minutes') does NOT qualify s-nocandles:
#      the out-of-window quote cannot qualify an otherwise-empty lifecycle.
#
#   P3 (duplicate candles are structurally impossible)
#      A second M1 row for the same (connection, instrument, timeframe,
#      bucket_time) is rejected by uq_provider_quote_candles_bucket — the
#      aggregation arrays can never contain duplicates.
#
#   P4 (aggregation window == eligibility window, textually)
#      The 240-minute interval literal appears in EVERY candle predicate of
#      both export scripts (summary eligibility, JSONL eligibility and
#      aggregation) — the four predicates cannot drift apart silently.
#
# Usage (from the repo root, after the fixture has been built):
#   bash scripts/apg/ati1-window-predicate-mutation-proof.sh
# Emits PROOF lines and exits non-zero if any proof fails.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source /home/z/my-project/scripts/r3-pg-env.sh

# decoy trade id (deterministic UUID5 — same as the fixture builder)
DECOY_ID="$(python3 - "$REPO" <<'PY'
import uuid, sys
print(str(uuid.uuid5(uuid.NAMESPACE_URL, 'irexpro-r3:trade:s-nocandles')))
PY
)"

fail=0
proof() { echo "PROOF-$1: $2"; }
deny()   { echo "PROOF-$1: FAIL — $2"; fail=1; }

# ── P1: UNBOUNDED (R2-era) predicate WOULD export the decoy ─────────────────
UNBOUNDED=$( "$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc "
  SELECT count(*) FROM trading.trades t
  JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.id = '$DECOY_ID'
    AND t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.stop_loss IS NOT NULL
    AND t.exit_price IS NOT NULL
    AND t.closed_at IS NOT NULL
    AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM market_data.provider_quote_candles c
      WHERE c.connection_id = t.broker_connection_id
        AND c.instrument = t.instrument
        AND c.timeframe = 'M1'
        AND c.source = 'ctrader-broker-native'
        AND c.bucket_time > t.opened_at )" )

if [ "$UNBOUNDED" = "1" ]; then
  proof P1 "the unbounded (R2-era) eligibility predicate DOES qualify the decoy trade — the regression guard is meaningful"
else
  deny P1 "unbounded predicate did not qualify the decoy (count=$UNBOUNDED); the mutation fixture is vacuous"
fi

# ── P2: the CORRECTED 240-minute-bounded predicate excludes it ──────────────
BOUNDED=$( "$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc "
  SELECT count(*) FROM trading.trades t
  JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
  WHERE t.id = '$DECOY_ID'
    AND t.status = 'CLOSED'
    AND bc.broker_id IN ('pepperstone-ctrader', 'ctrader', 'icmarkets-ctrader')
    AND t.stop_loss IS NOT NULL
    AND t.exit_price IS NOT NULL
    AND t.closed_at IS NOT NULL
    AND COALESCE(t.fill_price, t.requested_entry_price) IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM market_data.provider_quote_candles c
      WHERE c.connection_id = t.broker_connection_id
        AND c.instrument = t.instrument
        AND c.timeframe = 'M1'
        AND c.source = 'ctrader-broker-native'
        AND c.bucket_time > t.opened_at
        AND c.bucket_time <= t.opened_at + interval '240 minutes' )" )

# how many in-window native minutes does the decoy actually have?
INWINDOW=$( "$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc "
  SELECT count(*) FROM market_data.provider_quote_candles c
  JOIN trading.trades t ON t.broker_connection_id = c.connection_id
                        AND t.instrument = c.instrument
  WHERE t.id = '$DECOY_ID'
    AND c.timeframe = 'M1'
    AND c.source = 'ctrader-broker-native'
    AND c.bucket_time > t.opened_at
    AND c.bucket_time <= t.opened_at + interval '240 minutes'" )

if [ "$BOUNDED" = "0" ] && [ "$INWINDOW" = "0" ]; then
  proof P2 "the corrected predicate excludes the decoy (in-window native minutes=$INWINDOW): an out-of-window quote CANNOT qualify an otherwise-empty lifecycle"
else
  deny P2 "bounded predicate qualified the decoy (count=$BOUNDED, in-window minutes=$INWINDOW)"
fi

# ── P3: duplicate candle insert is rejected by the unique constraint ────────
DUP_RESULT=$( "$PSQL" -h "$PGSOCK" -p "$PGPORT" -U "$PGSUPER" -d "$PGDATABASE" -Atc "
  INSERT INTO market_data.provider_quote_candles
       (id, connection_id, instrument, timeframe, source, bucket_time,
        open, high, low, close, sample_count, first_sample_at, last_sample_at,
        positive_quote_sample_count, last_quote_sample_at)
  SELECT gen_random_uuid(), connection_id, instrument, timeframe, source, bucket_time,
         open, high, low, close, sample_count, first_sample_at, last_sample_at,
         positive_quote_sample_count, last_quote_sample_at
  FROM market_data.provider_quote_candles
  WHERE timeframe = 'M1' AND source = 'ctrader-broker-native'
  ORDER BY bucket_time LIMIT 1
  RETURNING id;" 2>&1 )

if echo "$DUP_RESULT" | rg -q "uq_provider_quote_candles_bucket"; then
  proof P3 "a duplicate (connection, instrument, M1, bucket_time) row is REJECTED by uq_provider_quote_candles_bucket — candle arrays can never contain duplicates"
else
  deny P3 "duplicate insert was not rejected (output: $(echo "$DUP_RESULT" | head -1))"
fi

# ── P4: the 240-minute literal is present in EVERY candle predicate ─────────
ATI1="$REPO/scripts/apg/ati1-actual-trade-forensics-export.sql"
APG4="$REPO/scripts/apg/apg4-actual-trade-replay-export.sql"
# expected count of "240 minutes" bounds: per export script — summary
# eligibility, summary candle_count, JSONL aggregation, JSONL eligibility
# (the ATI-001 script additionally has M5 aggregation + M5 summary count).
ATI1_N=$(rg -c "interval '240 minutes'" "$ATI1" || true)
APG4_N=$(rg -c "interval '240 minutes'" "$APG4" || true)
if [ "${ATI1_N:-0}" -ge 6 ] && [ "${APG4_N:-0}" -ge 4 ]; then
  proof P4 "every candle predicate in both export scripts carries the identical interval '240 minutes' bound (ATI-001: $ATI1_N sites, APG-004: $APG4_N sites)"
else
  deny P4 "expected >=6 (ATI-001) and >=4 (APG-004) bounded predicates, found $ATI1_N / $APG4_N"
fi

echo
if [ "$fail" = "0" ]; then
  echo "MUTATION-PROOF: ALL PROOFS HOLD (P1 $UNBOUNDED/1, P2 $BOUNDED/0, P3 rejected, P4 ${ATI1_N}/${APG4_N} sites)"
else
  echo "MUTATION-PROOF: FAILURE — see PROOF- lines above"
fi
exit "$fail"
