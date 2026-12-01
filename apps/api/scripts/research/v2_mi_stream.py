#!/usr/bin/env python3
"""Research-only streaming quote microstructure features (not trade volume).

Process one authorized HistData tick ZIP/CSV at a time. Fixed EST -> UTC,
bounded reorder, no extracted tick files, no fit/labels or order authority.
Minute features are conservatively available after the next observed tick
and the bounded reordering allowance. Partial edge
minutes are discarded. Gaps are explicit, never forward-filled.
"""
from __future__ import annotations
import argparse
import csv
from datetime import datetime, timedelta, timezone
import hashlib
import heapq
import json
import math
from pathlib import Path
from zipfile import ZipFile

UTC = timezone.utc
FIXED_EST = timezone(timedelta(hours=-5))
PAIRS = {"EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD"}
FIELDS = ("minuteUtc", "availableAtUtc", "ticks", "upMoves", "downMoves",
          "unchangedMoves", "quoteDirectionImbalance", "midLogReturn",
          "midRealizedVariance", "meanSpreadPips", "maxSpreadPips",
          "lastSpreadPips", "firstTickDelayMs", "lastTickAgeMs",
          "maxInternalGapMs", "missingMinutesBefore", "interiorMinute")


def hash_file(p):
    h = hashlib.sha256()
    with p.open("rb") as f:
        for data in iter(lambda: f.read(1 << 20), b""):
            h.update(data)
    return h.hexdigest()


def read_ticks(handle):
    for lineno, raw in enumerate(handle, 1):
        if not raw.strip():
            continue
        try:
            cols = raw.decode("ascii").strip().split(",")
            t = cols[0]
            if len(t) != 18 or t[8] != " ":
                raise ValueError()
            at = datetime.strptime(t, "%Y%m%d %H%M%S%f").replace(
                tzinfo=FIXED_EST).astimezone(UTC)
            bid, ask = float(cols[1]), float(cols[2])
            if not (math.isfinite(bid) and math.isfinite(ask)
                    and 0 < bid <= ask):
                raise ValueError()
        except (ValueError, IndexError, UnicodeError) as exc:
            raise ValueError(f"INVALID_TICK_ROW:{lineno}") from exc
        yield at, bid, ask


def ordered(ticks, lag_seconds=1, max_buffer=100000):
    heap, newest = [], None
    for n, (t, bid, ask) in enumerate(ticks):
        if newest is not None and (newest-t).total_seconds() > lag_seconds:
            raise ValueError("TICK_REORDER_WINDOW_EXCEEDED")
        newest = t if newest is None else max(newest, t)
        heapq.heappush(heap, (t, n, bid, ask))
        if len(heap) > max_buffer:
            raise ValueError("TICK_REORDER_BUFFER_EXCEEDED")
        watermark = newest - timedelta(seconds=lag_seconds)
        while heap and heap[0][0] < watermark:
            at, _, b, a = heapq.heappop(heap)
            yield at, b, a
    while heap:
        at, _, b, a = heapq.heappop(heap)
        yield at, b, a


def features(ticks, pair):
    if pair not in PAIRS:
        raise ValueError("UNKNOWN_PAIR")
    pip = .01 if pair.endswith("JPY") else .0001
    minute, prev, acc, first_bucket = None, None, None, True
    last_emitted = None

    def finish(m, a, last, next_tick):
        end = m + timedelta(minutes=1)
        return dict(zip(FIELDS, (
            m.isoformat(), (max(end, next_tick) + timedelta(seconds=1)).isoformat(),
            a["n"], a["up"], a["down"],
            a["flat"], (a["up"]-a["down"])/max(1, a["n"]-1),
            math.log(a["last"]/a["first"]), a["rv"],
            a["spreadSum"]/a["n"], a["spreadMax"], a["spreadLast"],
            (a["firstAt"]-m).total_seconds()*1000,
            (end-a["lastAt"]).total_seconds()*1000, a["gap"],
            0 if last is None else int((m-last).total_seconds()/60)-1,
            True)))

    for at, bid, ask in ticks:
        if (at.tzinfo is None or at.utcoffset() != timedelta(0)
                or not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask)):
            raise ValueError("INVALID_UTC_QUOTE")
        if prev is not None and at < prev:
            raise ValueError("UNORDERED_TICKS")
        prev = at
        m = at.replace(second=0, microsecond=0)
        mid, spread = (bid+ask)/2, (ask-bid)/pip
        if m != minute:
            if acc is not None:
                if first_bucket:
                    first_bucket = False
                else:
                    yield finish(minute, acc, last_emitted, at)
                    last_emitted = minute
            minute = m
            acc = {"n": 1, "up": 0, "down": 0, "flat": 0,
                   "first": mid, "last": mid, "rv": 0.,
                   "spreadSum": spread, "spreadMax": spread,
                   "spreadLast": spread, "firstAt": at, "lastAt": at, "gap": 0.}
            continue
        delta = math.log(mid/acc["last"])
        acc["up" if delta > 0 else "down" if delta < 0 else "flat"] += 1
        acc["rv"] += delta*delta
        acc["n"] += 1
        acc["spreadSum"] += spread
        acc["spreadMax"] = max(acc["spreadMax"], spread)
        acc["spreadLast"] = spread
        acc["gap"] = max(acc["gap"], (at-acc["lastAt"]).total_seconds()*1000)
        acc["last"], acc["lastAt"] = mid, at
    # Final minute cannot be established complete from a finite input alone.


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--pair", choices=sorted(PAIRS), required=True)
    args = ap.parse_args()
    manifest = args.out.with_suffix(".manifest.json")
    if args.out.exists() or manifest.exists():
        raise SystemExit("IMMUTABLE_OUTPUT_ALREADY_EXISTS")
    source_hash = hash_file(args.input)
    tmp = args.out.with_suffix(args.out.suffix+".tmp")
    rows, gaps = 0, 0
    try:
        with tmp.open("x", newline="", encoding="utf-8") as out:
            writer = csv.DictWriter(out, fieldnames=FIELDS)
            writer.writeheader()
            def consume(handle):
                nonlocal rows, gaps
                for row in features(ordered(read_ticks(handle)), args.pair):
                    writer.writerow(row)
                    rows += 1
                    gaps += row["missingMinutesBefore"]
            if args.input.suffix.lower() == ".zip":
                with ZipFile(args.input) as z:
                    names = [n for n in z.namelist()
                             if n.lower().endswith(".csv") and "_t_" in n.lower()]
                    if len(names) != 1:
                        raise ValueError("AMBIGUOUS_TICK_ZIP")
                    with z.open(names[0]) as h:
                        consume(h)
            else:
                with args.input.open("rb") as h:
                    consume(h)
        if rows == 0 or hash_file(args.input) != source_hash:
            raise ValueError("EMPTY_OR_CHANGED_SOURCE")
        tmp.rename(args.out)
        with manifest.open("x", encoding="utf-8") as f:
            json.dump({"artifact": "mi-stream-quote-features-v1",
                       "researchOnly": True, "pair": args.pair,
                       "sourceSha256": source_hash, "outputSha256": hash_file(args.out),
                       "rows": rows, "missingInteriorMinutes": gaps,
                       "sourceTimezone": "fixed UTC-05:00 (no DST)",
                       "availability": "max(minute end, next observed quote event time) + 1s reorder allowance; not measured arrival time",
                       "edgePolicy": "first and last minute discarded",
                       "limitations": ["quote updates not executed trade flow",
                                       "coverage not independently certified",
                                       "no return labels or trading authority"]}, f, indent=2)
            f.write("\n")
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
