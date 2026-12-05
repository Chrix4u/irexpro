from __future__ import annotations

import csv
import json
from datetime import UTC, datetime, timedelta

import pytest

from app.domain.training.histdata_label_clock import (
    LabelClockAmbiguousError,
    LabelClockUnanchorableError,
    detect_label_clock_offsets,
    is_edt,
    repair_label_clocks,
    repair_m1_csv,
    split_label_clock_segments,
    true_ny_close_utc,
    us_dst_end,
    us_dst_start,
    verify_label_clocks,
)

PIP = 0.0001


def bars(start: datetime, minutes: int, *, step=1) -> list[datetime]:
    return [start + timedelta(minutes=step * k) for k in range(minutes)]


def flat(highs_lows, value=1.0):
    return [value for _ in highs_lows]


# --- DST calendar -----------------------------------------------------------


def test_us_dst_boundaries_are_second_march_sunday_and_first_november_sunday() -> None:
    assert us_dst_start(2026) is not None
    assert us_dst_start(2026).weekday() == 6  # Sunday
    assert us_dst_start(2026) == datetime(2026, 3, 8).date()
    assert us_dst_end(2026) == datetime(2026, 11, 1).date()
    assert us_dst_end(2026).weekday() == 6


def test_is_edt_gates_the_summer_season() -> None:
    assert is_edt(datetime(2026, 7, 4).date()) is True
    assert is_edt(datetime(2026, 1, 15).date()) is False
    # DST start day itself is EDT; the day before DST start is EST.
    assert is_edt(us_dst_start(2026)) is True
    assert is_edt(us_dst_start(2026) - timedelta(days=1)) is False


def test_true_ny_close_utc_follows_the_season() -> None:
    edt_friday = datetime(2026, 7, 3).date()  # Friday in EDT season
    est_friday = datetime(2026, 12, 4).date()  # Friday in EST season
    assert edt_friday.weekday() == 4 and est_friday.weekday() == 4
    assert true_ny_close_utc(edt_friday) == datetime(2026, 7, 3, 21, 0, tzinfo=UTC)
    assert true_ny_close_utc(est_friday) == datetime(2026, 12, 4, 22, 0, tzinfo=UTC)


# --- segment splitting ------------------------------------------------------


def test_split_segments_cuts_weekends_and_clock_switches_only() -> None:
    base = datetime(2026, 7, 6, 0, 0, tzinfo=UTC)  # Monday, EDT season
    # 3 continuous minutes, a 28-minute hole (lunch gap, no cut),
    # 2 continuous minutes, then a 3600s clock-switch cut, 2 minutes,
    # then a weekend-scale 24h gap, 2 minutes.
    ts = bars(base, 3) + bars(base + timedelta(minutes=30), 2)
    ts += bars(ts[-1] + timedelta(seconds=3600), 2)
    ts += bars(ts[-1] + timedelta(hours=24), 2)
    segments = split_label_clock_segments(ts)
    assert len(segments) == 3
    assert segments[0] == (0, 5)  # the 28-min hole is NOT a cut
    assert segments[1] == (5, 7)
    assert segments[2] == (7, 9)


# --- anchoring --------------------------------------------------------------


def test_event_anchor_unanimous_votes_anchor_a_late_segment() -> None:
    # Wednesday 2026-07-01 (EDT season). True 8:30 ET release = 12:30 UTC.
    # A late-labeled vintage stamps the spike at 13:30 UTC -> offset +1.
    start = datetime(2026, 7, 1, 13, 0, tzinfo=UTC)
    ts = bars(start, 90)
    highs = [1.0] * 90
    lows = [1.0] * 90
    # One 12-pip-range spike bar at 13:30 UTC (late).
    spike = ts.index(start + timedelta(minutes=30))
    highs[spike] = 1.0012
    lows[spike] = 1.0000
    decisions = detect_label_clock_offsets(ts, highs, lows, PIP)
    assert decisions[0]["anchor"] == "event"
    assert decisions[0]["offset_hours"] == 1
    assert decisions[0]["votes"] == 1


def test_event_anchor_ambiguous_votes_fail_closed() -> None:
    # Two contradictory spikes: one at 12:30 UTC (correct) and one at
    # 13:30 UTC (late) inside a single segment must REFUSE to guess.
    start = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)
    ts = bars(start, 120)
    highs = [1.0] * 120
    lows = [1.0] * 120
    correct_spike = ts.index(start + timedelta(minutes=30))  # 12:30
    late_spike = ts.index(start + timedelta(minutes=90))  # 13:30
    highs[correct_spike] = 1.0012
    lows[correct_spike] = 1.0000
    highs[late_spike] = 1.0012
    lows[late_spike] = 1.0000
    with pytest.raises(LabelClockAmbiguousError, match="contradictory event votes"):
        detect_label_clock_offsets(ts, highs, lows, PIP)


def test_event_anchor_contradictory_votes_resolved_by_friday_close_tiebreak() -> None:
    # Friday 2026-07-03 (EDT season): a correct 12:30 UTC release spike and
    # an unrelated 13:30 UTC large-range minute (no scheduled 08:30 ET
    # release that day) vote contradictorily. The segment's last Friday bar
    # at the true 21:00 UTC NY close resolves the tiebreak at offset 0 with
    # the dissenting vote disclosed (EURUSD 2025-01 case: three documented
    # 08:30 ET release days at 13:30 UTC vs one 14:30 UTC non-release move
    # in EST season).
    start = datetime(2026, 7, 3, 12, 0, tzinfo=UTC)
    ts = bars(start, 541)  # 12:00 .. 21:00 (last bar = true NY close)
    highs = [1.0] * len(ts)
    lows = [1.0] * len(ts)
    correct_spike = ts.index(start + timedelta(minutes=30))  # 12:30, vote 0
    unrelated_move = ts.index(start + timedelta(minutes=90))  # 13:30, vote 1
    for i in (correct_spike, unrelated_move):
        highs[i] = 1.0012
        lows[i] = 1.0000
    decisions = detect_label_clock_offsets(ts, highs, lows, PIP)
    assert decisions[0]["anchor"] == "event+close-tiebreak"
    assert decisions[0]["offset_hours"] == 0
    assert decisions[0]["votes"] == 2
    assert decisions[0]["dissent"] == 1
    assert decisions[0]["inherited"] is False


def test_close_tiebreak_resolves_a_late_segment_despite_a_correct_vote() -> None:
    # The Friday close is the tiebreaker, not the event majority: a
    # genuinely-late (EDT-labeled) Friday segment whose last bar closes
    # 22:00 UTC (true NY close 21:00, EDT season) resolves at offset 1 even
    # though the event votes split 1-vs-1 (one unrelated 12:30 UTC move and
    # the late-stamped 13:30 UTC release).
    start = datetime(2026, 7, 3, 12, 0, tzinfo=UTC)
    ts = bars(start, 601)  # 12:00 .. 22:00 (late vintage: close one hour late)
    highs = [1.0] * len(ts)
    lows = [1.0] * len(ts)
    unrelated_move = ts.index(start + timedelta(minutes=30))  # 12:30, vote 0
    late_release = ts.index(start + timedelta(minutes=90))  # 13:30, vote 1
    for i in (unrelated_move, late_release):
        highs[i] = 1.0012
        lows[i] = 1.0000
    decisions = detect_label_clock_offsets(ts, highs, lows, PIP)
    assert decisions[0]["anchor"] == "event+close-tiebreak"
    assert decisions[0]["offset_hours"] == 1  # close anchor: 22:00 vs 21:00
    assert decisions[0]["votes"] == 2
    assert decisions[0]["dissent"] == 1  # the vote-0 spike dissented


def test_close_anchor_uses_last_friday_bar() -> None:
    # Segment ending Friday 2026-07-03 (EDT season). True close 21:00 UTC;
    # a late vintage ends 22:00 -> offset +1.
    close_late = datetime(2026, 7, 3, 22, 0, tzinfo=UTC)
    ts = bars(close_late - timedelta(minutes=3), 3)
    highs = [1.0] * 3
    lows = [1.0] * 3
    decisions = detect_label_clock_offsets(ts, highs, lows, PIP)
    assert decisions[0]["anchor"] == "close"
    assert decisions[0]["offset_hours"] == 1


def test_first_segment_unanchorable_fails_closed() -> None:
    # Monday mid-month, no event spike, no Friday close: no anchor and no
    # previous segment to inherit from.
    ts = bars(datetime(2026, 7, 6, 15, 0, tzinfo=UTC), 10)
    highs = [1.0] * 10
    lows = [1.0] * 10
    with pytest.raises(LabelClockUnanchorableError, match="unanchorable"):
        detect_label_clock_offsets(ts, highs, lows, PIP)


# --- repair -----------------------------------------------------------------


def test_repair_shifts_only_late_segments_and_drops_overlap() -> None:
    # EST season (2026-12-01, Tuesday). Segment A (correct labels, offset 0)
    # runs 12:31..13:30 and is anchored by its 13:30 release spike (expected
    # hour in EST season). The provider clock switch leaves a 3600s gap;
    # segment B is stamped 14:30..15:29 with its release spike at 14:30 (the
    # late hour in EST season) -> offset +1. B shifted -1h becomes
    # 13:30..14:29, so its first bar collides with A's last bar and must be
    # dropped (disclosed, strict ordering preserved).
    a_start = datetime(2026, 12, 1, 12, 31, tzinfo=UTC)
    ts_a = [a_start + timedelta(minutes=k) for k in range(60)]  # 12:31..13:30
    b_start = a_start + timedelta(hours=1, minutes=59)  # 14:30 (3600s gap after 13:30)
    ts_b = [b_start + timedelta(minutes=k) for k in range(60)]  # 14:30..15:29
    ts = ts_a + ts_b
    highs = [1.0] * len(ts)
    lows = [1.0] * len(ts)
    # Correct anchor for A: 13:30 spike (expected hour, EST season).
    a_spike = 59  # 13:30 within A
    highs[a_spike] = 1.0012
    lows[a_spike] = 1.0000
    # Late anchor for B: 14:30 spike (late hour, EST season).
    b_spike = 60  # 14:30 within B
    highs[b_spike] = 1.0012
    lows[b_spike] = 1.0000
    repaired, report = repair_label_clocks(ts, highs, lows, PIP)
    assert report.segments[0]["offset_hours"] == 0
    assert report.segments[1]["offset_hours"] == 1
    assert report.shifted_segments == 1
    assert report.defect_found is True
    # Exactly B's first bar collides with A's last bar after the shift.
    assert report.dropped_boundary_bars == 1
    assert len(repaired) == 119
    assert all(repaired[i] < repaired[i + 1] for i in range(len(repaired) - 1))
    # The surviving B bars are exactly the shifted ones after the overlap.
    assert repaired[-1] == datetime(2026, 12, 1, 14, 29, tzinfo=UTC)


def test_verify_reports_defect_without_mutation() -> None:
    start = datetime(2026, 7, 1, 13, 0, tzinfo=UTC)
    ts = bars(start, 90)
    highs = [1.0] * 90
    lows = [1.0] * 90
    spike = ts.index(start + timedelta(minutes=30))
    highs[spike] = 1.0012
    report = verify_label_clocks(ts, highs, lows, PIP)
    assert report.defect_found is True
    assert report.shifted_segments == 1
    assert ts[0] == start  # untouched


# --- corpus-level CSV repair ------------------------------------------------


def _write_month(tmp_path, first: datetime, *, late_hours: int, rows: int = 40):
    csv_file = tmp_path / "EURUSD_202607_M1.csv"
    stamp = first + timedelta(hours=late_hours)
    with csv_file.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(
            [
                "timestamp", "open", "high", "low", "close", "volume",
                "tick_volume", "spread_points", "price_digits", "quote_volume",
            ]
        )
        for k in range(rows):
            t = stamp + timedelta(minutes=k)
            writer.writerow(
                [t.isoformat(), 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5, 5, 0.0]
            )
    manifest = {
        "instrument": "EURUSD",
        "price_digits": 5,
        "row_count": rows,
        "dataset_sha256": "0" * 64,
    }
    (tmp_path / "EURUSD_202607_M1.manifest.json").write_text(
        json.dumps(manifest), encoding="utf-8"
    )
    return csv_file


def test_repair_m1_csv_shifts_late_month_and_discloses_in_manifest(tmp_path) -> None:
    # Friday 2026-07-03, EDT season; a late vintage stamps the last Friday
    # bar 22:00 UTC instead of the true 21:00 close.
    csv_file = _write_month(
        tmp_path,
        first=datetime(2026, 7, 3, 21, 0, tzinfo=UTC) - timedelta(minutes=39),
        late_hours=1,
    )
    report = repair_m1_csv(csv_file)
    assert report["applied"] is True
    assert report["shifted_segments"] == 1
    manifest = json.loads(
        (tmp_path / "EURUSD_202607_M1.manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["clock_realignment"]["applied"] is True
    assert manifest["row_count"] == 40
    assert manifest["row_count_before_clock_repair"] == 40
    with csv_file.open(newline="", encoding="utf-8") as handle:
        next(csv.reader(handle))
        first_ts = datetime.fromisoformat(next(csv.reader(handle))[0])
    assert first_ts == datetime(2026, 7, 3, 20, 21, tzinfo=UTC)


def test_repair_m1_csv_correct_month_leaves_data_untouched(tmp_path) -> None:
    # True 21:00 close labels: no defect, no rewrite, still disclosed.
    csv_file = _write_month(
        tmp_path,
        first=datetime(2026, 7, 3, 21, 0, tzinfo=UTC) - timedelta(minutes=39),
        late_hours=0,
    )
    before = csv_file.read_bytes()
    report = repair_m1_csv(csv_file)
    assert report["applied"] is False
    assert csv_file.read_bytes() == before


def test_repair_m1_csv_refuses_missing_manifest(tmp_path) -> None:
    csv_file = _write_month(
        tmp_path, first=datetime(2026, 7, 3, 21, 0, tzinfo=UTC), late_hours=0
    )
    (tmp_path / "EURUSD_202607_M1.manifest.json").unlink()
    with pytest.raises(Exception, match="manifest not found"):
        repair_m1_csv(csv_file)
