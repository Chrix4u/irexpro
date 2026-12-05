"""Label-clock verification and repair for HistData-derived M1 bars.

MEASURED DEFECT (HX corpus remediation, 2026-11-29): HistData Generic
ASCII tick vintages are NOT uniformly fixed-EST labeled. Summer vintages
carry NY-local-style EDT labels while winter vintages stay EST, and the
provider's clock switches land at unpredictable points (late-October
Sundays in some files, the April-1 first day in others). The fixed
+5h EST-to-UTC conversion used by ``import_histdata_ticks`` therefore
stamps every EDT-labeled segment ONE HOUR LATE relative to true UTC.

EVIDENCE ANCHORS (measured on the five-year six-pair corpus):
  - US 8:30 ET data releases spike at true 12:30 UTC (EDT season) or
    13:30 UTC (EST season); EDT-labeled vintages pre-repair stamp them
    one hour late.
  - The true New York weekly close is 17:00 ET = 21:00 UTC (EDT
    season) / 22:00 UTC (EST season); late-labeled vintages close one
    hour late.
  - Month-boundary price continuity across Mar/Apr, Sep/Oct, Oct/Nov.

ALGORITHM (fail-closed): per file, split the bar series at weekend gaps
(>= 24h) and at internal ~1h forward jumps (3540-3660s, provider clock
switches). Anchor every segment independently:
  (a) unanimous event-spike votes (range >= 10 pips on :30 minutes in
      the 12:00-15:00 UTC window, voted against the true release time
      for that date's DST season), falling back to
  (b) the segment's last Friday bar against the true NY close
      (validated 19:00-23:30 UTC window, offset in {0, 1}).
When event votes are CONTRADICTORY (a :30 UTC spike can be an unrelated
market move on a day with NO scheduled 08:30 ET release), the segment's
Friday-close anchor is the tiebreaker (disclosed as
``event+close-tiebreak`` with the dissenting vote count); if no close
anchor exists either, the segment fails closed.
The FIRST segment MUST be anchored; later segments may inherit the
previous segment's offset only when both anchors are unavailable.
Anything else fails closed (``LabelClockUnanchorableError``) — the
caller must NOT silently guess. Every segment whose offset is +1h is
shifted -3600s; boundary bars that overlap after the shift are dropped
and disclosed.

All decisions are returned in a per-segment report so the importer and
the corpus repair tool can disclose them in the manifest under
``clock_realignment``.
"""
from __future__ import annotations

import csv
import hashlib
import json
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

WEEKEND_GAP_SECONDS = 24 * 3600
CLOCK_SWITCH_GAP_SECONDS = (3540, 3660)
EVENT_WINDOW_HOURS_UTC = (12, 15)
EVENT_MINUTE_UTC = 30
EVENT_RANGE_PIPS = 10
CLOSE_WINDOW_HOURS_UTC = (19, 23)
CLOSE_HOUR_MAX_EXCLUSIVE = 23
VALID_OFFSETS = (0, 1)


class LabelClockError(ValueError):
    """Base class for label-clock verification failures."""


class LabelClockUnanchorableError(LabelClockError):
    """A segment could not be anchored and cannot inherit safely."""


class LabelClockAmbiguousError(LabelClockError):
    """Anchor evidence within a segment is contradictory."""


@dataclass(frozen=True)
class SegmentAnchor:
    source: str | None
    offset_hours: int | None
    votes: int
    dissent: int = 0


@dataclass
class LabelClockReport:
    segments: list[dict] = field(default_factory=list)
    shifted_segments: int = 0
    dropped_boundary_bars: int = 0
    defect_found: bool = False

    def as_dict(self) -> dict:
        return {
            "segments": self.segments,
            "shifted_segments": self.shifted_segments,
            "dropped_boundary_bars": self.dropped_boundary_bars,
            "defect_found": self.defect_found,
        }


def us_dst_start(year: int) -> date:
    """Second Sunday of March (US DST start)."""
    d = date(year, 3, 1)
    sundays = 0
    while True:
        if d.weekday() == 6:
            sundays += 1
            if sundays == 2:
                return d
        d += timedelta(days=1)


def us_dst_end(year: int) -> date:
    """First Sunday of November (US DST end)."""
    d = date(year, 11, 1)
    while d.weekday() != 6:
        d += timedelta(days=1)
    return d


def is_edt(d: date) -> bool:
    return us_dst_start(d.year) <= d < us_dst_end(d.year)


def true_ny_close_utc(d: date) -> datetime:
    """17:00 New York close in UTC: 21:00 (EDT) or 22:00 (EST)."""
    hour = 21 if is_edt(d) else 22
    return datetime(d.year, d.month, d.day, hour, 0, tzinfo=UTC)


def split_label_clock_segments(timestamps: list[datetime]) -> list[tuple[int, int]]:
    """Cut at weekend gaps (>= 24h) and ~1h forward clock-switch jumps."""
    cuts = [0]
    for i in range(1, len(timestamps)):
        gap = (timestamps[i] - timestamps[i - 1]).total_seconds()
        if gap >= WEEKEND_GAP_SECONDS:
            cuts.append(i)
        elif CLOCK_SWITCH_GAP_SECONDS[0] <= gap <= CLOCK_SWITCH_GAP_SECONDS[1]:
            cuts.append(i)
    cuts.append(len(timestamps))
    return [(cuts[k], cuts[k + 1]) for k in range(len(cuts) - 1)]


def _event_votes(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
    a: int,
    b: int,
) -> list[int]:
    votes: list[int] = []
    for i in range(a, b):
        t = timestamps[i]
        if t.minute != EVENT_MINUTE_UTC or t.second != 0:
            continue
        if not (EVENT_WINDOW_HOURS_UTC[0] <= t.hour <= EVENT_WINDOW_HOURS_UTC[1]):
            continue
        if (highs[i] - lows[i]) < EVENT_RANGE_PIPS * pip:
            continue
        edt_season = is_edt(t.date())
        expected_hour, late_hour = (12, 13) if edt_season else (13, 14)
        if t.hour == expected_hour:
            votes.append(0)
        elif t.hour == late_hour:
            votes.append(1)
    return votes


def _close_offset(
    timestamps: list[datetime],
    a: int,
    b: int,
) -> int | None:
    last = timestamps[b - 1]
    if last.weekday() != 4:
        return None
    if not (CLOSE_WINDOW_HOURS_UTC[0] <= last.hour < CLOSE_HOUR_MAX_EXCLUSIVE):
        return None
    offset = round((last - true_ny_close_utc(last.date())).total_seconds() / 3600.0)
    return offset if offset in VALID_OFFSETS else None


def anchor_segment(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
    a: int,
    b: int,
) -> SegmentAnchor:
    """Anchor one segment: unanimous event votes, else Friday close.

    Contradictory event votes (a :30 UTC spike can be an unrelated market
    move — e.g. a large-range minute on a day with NO scheduled 08:30 ET
    release) are resolved by the segment's Friday-close anchor, with the
    dissenting vote count disclosed. If neither anchor resolves the
    segment it fails closed via :class:`LabelClockAmbiguousError`.
    """
    votes = _event_votes(timestamps, highs, lows, pip, a, b)
    if votes:
        if len(set(votes)) == 1:
            return SegmentAnchor(source="event", offset_hours=votes[0], votes=len(votes))
        close_offset = _close_offset(timestamps, a, b)
        if close_offset is None:
            raise LabelClockAmbiguousError(
                f"contradictory event votes in segment [{a}, {b}) with no "
                f"resolving Friday-close anchor: {votes}"
            )
        return SegmentAnchor(
            source="event+close-tiebreak",
            offset_hours=close_offset,
            votes=len(votes),
            dissent=len(votes) - votes.count(close_offset),
        )
    close_offset = _close_offset(timestamps, a, b)
    if close_offset is not None:
        return SegmentAnchor(source="close", offset_hours=close_offset, votes=1)
    return SegmentAnchor(source=None, offset_hours=None, votes=0)


def detect_label_clock_offsets(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
) -> list[dict]:
    """Per-segment offsets. First segment must be anchored; later segments
    may inherit the previous offset only when both anchors are unavailable."""
    if not timestamps:
        raise LabelClockError("empty bar series")
    segments = split_label_clock_segments(timestamps)
    decisions: list[dict] = []
    previous_offset: int | None = None
    for a, b in segments:
        anchor = anchor_segment(timestamps, highs, lows, pip, a, b)
        if anchor.offset_hours is None:
            if previous_offset is None:
                raise LabelClockUnanchorableError(
                    f"first segment [{a}, {b}) is unanchorable; refusing to guess"
                )
            offset = previous_offset
            inherited = True
        else:
            offset = anchor.offset_hours
            inherited = False
        decisions.append(
            {
                "from": timestamps[a].isoformat(),
                "to": timestamps[b - 1].isoformat(),
                "anchor": anchor.source,
                "offset_hours": offset,
                "votes": anchor.votes,
                "dissent": anchor.dissent,
                "inherited": inherited,
            }
        )
        previous_offset = offset
    return decisions


def repair_label_clocks_with_indices(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
) -> tuple[list[datetime], list[int], LabelClockReport]:
    """Variant of :func:`repair_label_clocks` that also returns the indices
    of the original rows that survive (boundary drops removed)."""
    decisions = detect_label_clock_offsets(timestamps, highs, lows, pip)
    segments = split_label_clock_segments(timestamps)
    report = LabelClockReport(segments=decisions)
    repaired: list[datetime] = []
    kept: list[int] = []
    last_t: datetime | None = None
    for (a, b), decision in zip(segments, decisions):
        shift = timedelta(seconds=-3600) if decision["offset_hours"] == 1 else timedelta()
        if shift:
            report.shifted_segments += 1
            report.defect_found = True
        for i in range(a, b):
            new_t = timestamps[i] + shift
            if last_t is not None and new_t <= last_t:
                report.dropped_boundary_bars += 1
                continue
            repaired.append(new_t)
            kept.append(i)
            last_t = new_t
    return repaired, kept, report


def repair_label_clocks(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
) -> tuple[list[datetime], LabelClockReport]:
    """Shift +1h-late segments back by 3600s, dropping overlap bars.

    Returns the repaired timestamp list (aligned by index with the input
    EXCEPT dropped boundary bars, which are removed) and a full report.
    """
    repaired, _kept, report = repair_label_clocks_with_indices(
        timestamps, highs, lows, pip
    )
    return repaired, report


def verify_label_clocks(
    timestamps: list[datetime],
    highs: list[float],
    lows: list[float],
    pip: float,
) -> LabelClockReport:
    """Detection only (no mutation): reports whether a defect exists."""
    decisions = detect_label_clock_offsets(timestamps, highs, lows, pip)
    report = LabelClockReport(segments=decisions)
    if any(d["offset_hours"] == 1 for d in decisions):
        report.defect_found = True
        report.shifted_segments = sum(1 for d in decisions if d["offset_hours"] == 1)
    return report


def repair_m1_csv(csv_path: str | Path) -> dict:
    """Repair one canonical M1 CSV in place and disclose in its manifest.

    Requires the sibling ``<name>.manifest.json``. Returns the report
    dict stored under ``clock_realignment``. Fails closed on unanchorable
    or ambiguous segments (no file is modified in that case).
    """
    csv_file = Path(csv_path)
    manifest_file = csv_file.with_suffix(".manifest.json")
    if not csv_file.is_file():
        raise LabelClockError(f"M1 CSV not found: {csv_file}")
    if not manifest_file.is_file():
        raise LabelClockError(f"manifest not found: {manifest_file}")

    with csv_file.open(newline="", encoding="utf-8") as handle:
        reader = csv.reader(handle)
        header = next(reader, None)
        if header is None or header[0] != "timestamp":
            raise LabelClockError(f"not a canonical M1 CSV: {csv_file}")
        rows = [row for row in reader]

    timestamps = [datetime.fromisoformat(row[0]) for row in rows]
    highs = [float(row[2]) for row in rows]
    lows = [float(row[3]) for row in rows]
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    pip = 10.0 ** -(int(manifest.get("price_digits", 5)) - 1)

    decisions = detect_label_clock_offsets(timestamps, highs, lows, pip)
    segments = split_label_clock_segments(timestamps)
    repaired: list[datetime] = []
    keep_rows: list[list[str]] = []
    last_t: datetime | None = None
    report = LabelClockReport(segments=decisions)
    for (a, b), decision in zip(segments, decisions):
        shift = timedelta(seconds=-3600) if decision["offset_hours"] == 1 else timedelta()
        if shift:
            report.shifted_segments += 1
            report.defect_found = True
        for i in range(a, b):
            new_t = timestamps[i] + shift
            if last_t is not None and new_t <= last_t:
                report.dropped_boundary_bars += 1
                continue
            row = list(rows[i])
            row[0] = new_t.isoformat()
            keep_rows.append(row)
            repaired.append(new_t)
            last_t = new_t

    if report.defect_found:
        temporary = csv_file.with_suffix(".csv.tmp")
        with temporary.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.writer(handle)
            writer.writerow(header)
            writer.writerows(keep_rows)
        temporary.replace(csv_file)
        manifest["row_count_before_clock_repair"] = manifest.get("row_count")
        manifest["row_count"] = len(keep_rows)
        manifest["start_timestamp"] = keep_rows[0][0] if keep_rows else None
        manifest["end_timestamp"] = keep_rows[-1][0] if keep_rows else None
        manifest["dataset_sha256"] = hashlib.sha256(csv_file.read_bytes()).hexdigest()

    manifest["clock_realignment"] = {
        "applied": report.defect_found,
        "shifted_segments": report.shifted_segments,
        "dropped_boundary_bars": report.dropped_boundary_bars,
        "segments": report.segments,
        "method": (
            "provider label clock is NY-local-style (EDT labels in summer "
            "vintages, EST in winter); fixed +5h conversion stamps EDT-labeled "
            "segments one hour late. Anchors: US 8:30 ET release spikes (true "
            "12:30 UTC EDT season / 13:30 UTC EST season) and the true 17:00 ET "
            "weekly close; unanchored segments inherit the previous segment. "
            "Fail-closed on ambiguous or unanchorable segments."
        ),
    }
    manifest_file.write_text(json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8")
    return manifest["clock_realignment"]


__all__ = [
    "LabelClockError",
    "repair_label_clocks_with_indices",
    "LabelClockUnanchorableError",
    "LabelClockAmbiguousError",
    "SegmentAnchor",
    "LabelClockReport",
    "us_dst_start",
    "us_dst_end",
    "is_edt",
    "true_ny_close_utc",
    "split_label_clock_segments",
    "anchor_segment",
    "detect_label_clock_offsets",
    "repair_label_clocks",
    "verify_label_clocks",
    "repair_m1_csv",
]
