from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.domain.training.import_histdata_ticks import (
    aggregate_histdata_ticks,
    import_histdata_ticks,
    parse_histdata_timestamp,
    reorder_histdata_ticks,
)


def _tick_lines(first_label: datetime, minutes: int, *, est_offset_hours: int = 0):
    """One tick per minute; labels are NY-local clock values."""
    lines = []
    for k in range(minutes):
        label = first_label + timedelta(minutes=k) - timedelta(hours=est_offset_hours)
        stamp = label.strftime("%Y%m%d %H%M%S000")
        lines.append(f"{stamp},1.2000,1.2002")
    return "\n".join(lines) + "\n"


def test_histdata_fixed_est_timestamp_converts_to_utc() -> None:
    assert parse_histdata_timestamp("20260501 000000168") == datetime(
        2026, 5, 1, 5, 0, 0, 168000, tzinfo=UTC
    )


def test_histdata_ticks_aggregate_midpoint_spread_and_tick_volume() -> None:
    ticks = iter(
        [
            (
                datetime(2026, 5, 1, 5, 0, 0, 168000, tzinfo=UTC),
                157.184,
                157.192,
            ),
            (
                datetime(2026, 5, 1, 5, 0, 1, 0, tzinfo=UTC),
                157.185,
                157.193,
            ),
            (
                datetime(2026, 5, 1, 5, 1, 0, 0, tzinfo=UTC),
                157.190,
                157.196,
            ),
        ]
    )
    rows = list(aggregate_histdata_ticks(ticks, price_digits=3))
    assert len(rows) == 2
    first = rows[0]
    assert first["timestamp"] == "2026-05-01T05:00:00+00:00"
    assert first["tick_volume"] == 2.0
    assert first["volume"] == 2.0
    assert first["spread_points"] == 8.0
    assert first["open"] == pytest.approx((157.184 + 157.192) / 2.0)
    assert first["close"] == pytest.approx((157.185 + 157.193) / 2.0)


def test_histdata_tick_order_must_be_chronological() -> None:
    ticks = iter(
        [
            (datetime(2026, 5, 1, 5, 1, tzinfo=UTC), 157.1, 157.2),
            (datetime(2026, 5, 1, 5, 0, tzinfo=UTC), 157.1, 157.2),
        ]
    )
    with pytest.raises(ValueError, match="not chronological"):
        list(aggregate_histdata_ticks(ticks, price_digits=3))


def test_histdata_one_second_jitter_is_reordered() -> None:
    ticks = iter(
        [
            (datetime(2026, 7, 1, 5, 30, 20, tzinfo=UTC), 157.10, 157.11),
            (datetime(2026, 7, 1, 5, 30, 19, tzinfo=UTC), 157.09, 157.10),
            (datetime(2026, 7, 1, 5, 30, 21, tzinfo=UTC), 157.11, 157.12),
        ]
    )
    ordered = list(reorder_histdata_ticks(ticks, max_backward_seconds=1.0))
    assert [row[0].second for row in ordered] == [19, 20, 21]


def test_histdata_jitter_beyond_one_second_fails_closed() -> None:
    ticks = iter(
        [
            (datetime(2026, 7, 1, 5, 30, 20, tzinfo=UTC), 157.10, 157.11),
            (datetime(2026, 7, 1, 5, 30, 18, tzinfo=UTC), 157.09, 157.10),
        ]
    )
    with pytest.raises(ValueError, match="exceeded bounded reorder window"):
        list(reorder_histdata_ticks(ticks, max_backward_seconds=1.0))


# --- label-clock integration (HX-2) -----------------------------------------


def test_import_repairs_edt_labeled_vintage_and_discloses(tmp_path) -> None:
    # Friday 2026-07-03 (EDT season). True NY close 21:00 UTC. An
    # EDT-labeled vintage carries NY-local labels; +5h conversion stamps
    # the last Friday bar at 22:00 UTC (one hour late). 301 true minutes
    # 16:00..21:00 -> converted 17:00..22:00 -> repaired 16:00..21:00.
    true_first_utc = datetime(2026, 7, 3, 16, 0, tzinfo=UTC)
    ticks = _tick_lines(true_first_utc, 301, est_offset_hours=4)  # EDT labels
    source = tmp_path / "vintage.csv"
    source.write_text(ticks, encoding="ascii")
    output = tmp_path / "out.csv"

    manifest = import_histdata_ticks(
        source, output, instrument="EURUSD", price_digits=5
    )

    assert manifest["start_timestamp"] == "2026-07-03T16:00:00+00:00"
    assert manifest["end_timestamp"] == "2026-07-03T21:00:00+00:00"
    verification = manifest["label_clock_verification"]
    assert verification["defect_found"] is True
    assert verification["shifted_segments"] == 1
    assert manifest["label_clock_policy"] == "repair"
    assert verification["segments"][0]["anchor"] == "close"
    assert verification["segments"][0]["offset_hours"] == 1
    assert manifest["row_count"] == 301


def test_import_clean_est_vintage_verifies_without_shift(tmp_path) -> None:
    # Fixed-EST labels (offset 0 from EST): +5h conversion lands the last
    # Friday bar exactly at the true 21:00 UTC close -> verified clean.
    true_first_utc = datetime(2026, 7, 3, 16, 0, tzinfo=UTC)
    ticks = _tick_lines(true_first_utc, 301, est_offset_hours=5)  # EST labels
    source = tmp_path / "vintage.csv"
    source.write_text(ticks, encoding="ascii")
    output = tmp_path / "out.csv"

    manifest = import_histdata_ticks(
        source, output, instrument="EURUSD", price_digits=5
    )

    assert manifest["label_clock_verification"]["verified_clean"] is True
    assert manifest["label_clock_verification"]["defect_found"] is False
    assert manifest["end_timestamp"] == "2026-07-03T21:00:00+00:00"


def test_import_verify_policy_fails_closed_on_defect(tmp_path) -> None:
    from app.domain.training.histdata_label_clock import LabelClockError

    true_first_utc = datetime(2026, 7, 3, 16, 0, tzinfo=UTC)
    ticks = _tick_lines(true_first_utc, 301, est_offset_hours=4)
    source = tmp_path / "vintage.csv"
    source.write_text(ticks, encoding="ascii")
    output = tmp_path / "out.csv"

    with pytest.raises(LabelClockError, match="label-clock defect detected"):
        import_histdata_ticks(
            source,
            output,
            instrument="EURUSD",
            price_digits=5,
            label_clock_policy="verify",
        )
    assert not output.exists()


def test_import_rejects_unknown_label_clock_policy(tmp_path) -> None:
    source = tmp_path / "vintage.csv"
    source.write_text(_tick_lines(datetime(2026, 7, 3, 16, 0, tzinfo=UTC), 301), "ascii")
    with pytest.raises(ValueError, match="label_clock_policy"):
        import_histdata_ticks(
            source,
            tmp_path / "out.csv",
            instrument="EURUSD",
            price_digits=5,
            label_clock_policy="guess",
        )
