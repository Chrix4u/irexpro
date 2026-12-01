"""Synthetic truth-table tests for the streaming research feature layer."""
import io
import math
import unittest
from datetime import datetime, timedelta, timezone
from v2_mi_stream import read_ticks, ordered, features

T = datetime(2026, 7, 1, 12, tzinfo=timezone.utc)


def tick(seconds, mid, half=.00005):
    return T + timedelta(seconds=seconds), mid-half, mid+half


class StreamTests(unittest.TestCase):
    def test_fixed_est_even_in_summer(self):
        row = next(read_ticks(io.BytesIO(b"20260701 070000123,1.1000,1.1002\n")))
        self.assertEqual(row[0], T + timedelta(milliseconds=123))

    def test_causal_minute_and_gap(self):
        path = [tick(0, 1.1), tick(60, 1.1), tick(80, 1.1001),
                tick(90, 1.10005), tick(240, 1.1), tick(260, 1.1),
                tick(300, 1.5)]
        rows = list(features(iter(path), "EURUSD"))
        self.assertEqual(len(rows), 2)  # first and last dropped
        a, b = rows
        self.assertEqual(a["availableAtUtc"], (T+timedelta(seconds=241)).isoformat())
        self.assertEqual(b["availableAtUtc"], (T+timedelta(seconds=301)).isoformat())
        self.assertEqual((a["ticks"], a["upMoves"], a["downMoves"]), (3,1,1))
        self.assertAlmostEqual(a["quoteDirectionImbalance"], 0.)
        self.assertAlmostEqual(a["midLogReturn"], math.log(1.10005/1.1))
        self.assertAlmostEqual(a["meanSpreadPips"], 1.)
        self.assertEqual(b["missingMinutesBefore"], 2)
        self.assertEqual(b["midLogReturn"], 0.)
        # Subsequent extreme quote cannot change already closed features.
        altered = path[:-1]+[tick(300, 0.8)]
        self.assertEqual(rows, list(features(iter(altered), "EURUSD")))

    def test_jpy_pips(self):
        rows = list(features(iter([tick(0, 150, .005), tick(60, 150, .005),
                                  tick(120, 150, .005)]), "USDJPY"))
        self.assertAlmostEqual(rows[0]["meanSpreadPips"], 1.)

    def test_bounded_reordering(self):
        rows = list(ordered(iter([tick(0, 1.1), tick(1.2, 1.1), tick(.6, 1.1)])))
        self.assertEqual([r[0] for r in rows], sorted(r[0] for r in rows))
        with self.assertRaisesRegex(ValueError, "REORDER_WINDOW"):
            list(ordered(iter([tick(3,1.1),tick(0,1.1)])))

    def test_reject_nonfinite_and_crossed_quotes(self):
        for raw in [b"20260701 070000123,nan,1.1\n",
                    b"20260701 070000123,1.2,1.1\n"]:
            with self.assertRaises(ValueError):
                list(read_ticks(io.BytesIO(raw)))


if __name__ == "__main__":
    unittest.main()
