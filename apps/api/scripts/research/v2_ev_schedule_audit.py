#!/usr/bin/env python3
"""
Independent release-schedule audit for the SIG-EV event ledger.

This is a PARTIAL audit: BLS annual schedule pages for 2021, 2022 and 2024
and the Federal Reserve FOMC calendar for 2021-2026 were independently
retrieved and transcribed. BLS pages for 2023, 2025 and 2026 were not
retrievable from this sandbox (the host returned 403; the web-fetch tool
quota was exhausted). Every event is therefore classified MATCH,
OUTSIDE_WINDOW or PENDING_SOURCE. The corrected EV runner refuses to run
while any in-window event is pending, so this report cannot authorize a
corrected run on its own.

Research-only. No order authority.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

LEDGER = Path("/home/z/my-project/repo/runs/v2-sig-campaign-20261129/"
              "ev-events-corrected-candidate-20261130.json")
OUT = Path("/home/z/my-project/repo/runs/v2-sig-campaign-20261129/"
           "ev-schedule-audit-partial-20261201.json")

BLS = {
    2021: {
        "PPI": ["01-15", "02-17", "03-12", "04-09", "05-13", "06-15",
                "07-14", "08-12", "09-10", "10-14", "11-09", "12-14"],
        "CPI": ["01-13", "02-10", "03-10", "04-13", "05-12", "06-10",
                "07-13", "08-11", "09-14", "10-13", "11-10", "12-10"],
        "EMPLOYMENT_SITUATION": ["01-08", "02-05", "03-05", "04-02",
                                 "05-07", "06-04", "07-02", "08-06",
                                 "09-03", "10-08", "11-05", "12-03"],
    },
    2022: {
        "PPI": ["01-13", "02-15", "03-15", "04-13", "05-12", "06-14",
                "07-14", "08-11", "09-14", "10-12", "11-15", "12-09"],
        "CPI": ["01-12", "02-10", "03-10", "04-12", "05-11", "06-10",
                "07-13", "08-10", "09-13", "10-13", "11-10", "12-13"],
        "EMPLOYMENT_SITUATION": ["01-07", "02-04", "03-04", "04-01",
                                 "05-06", "06-03", "07-08", "08-05",
                                 "09-02", "10-07", "11-04", "12-02"],
    },
    # 2024 page lists the three releases per month in the order
    # Employment, CPI, PPI.
    2024: {
        "EMPLOYMENT_SITUATION": ["01-05", "02-02", "03-08", "04-05",
                                 "05-03", "06-07", "07-05", "08-02",
                                 "09-06", "10-04", "11-01", "12-06"],
        "CPI": ["01-11", "02-13", "03-12", "04-10", "05-15", "06-12",
                "07-11", "08-14", "09-11", "10-10", "11-13", "12-11"],
        "PPI": ["01-12", "02-16", "03-14", "04-11", "05-14", "06-13",
                "07-12", "08-13", "09-12", "10-11", "11-14", "12-12"],
    },
}

FOMC_FINAL_DAYS = {
    2021: ["01-27", "03-17", "04-28", "06-16", "07-28", "09-22",
           "11-03", "12-15"],
    2022: ["01-26", "03-16", "05-04", "06-15", "07-27", "09-21",
           "11-02", "12-14"],
    2023: ["02-01", "03-22", "05-03", "06-14", "07-26", "09-20",
           "11-01", "12-13"],
    2024: ["01-31", "03-20", "05-01", "06-12", "07-31", "09-18",
           "11-07", "12-18"],
    2025: ["01-29", "03-19", "05-07", "06-18", "07-30", "09-17",
           "10-29", "12-10"],
    2026: ["01-28", "03-18", "04-29", "06-17", "07-29", "09-16",
           "10-28", "12-09"],
}

BLS_URL = "https://www.bls.gov/schedule/{year}/home.htm"
FED_URL = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def source_hash(year: int, family: str) -> str:
    if family == "FOMC":
        return sha256_text(FED_URL + "|" + json.dumps(FOMC_FINAL_DAYS[year]))
    return sha256_text(BLS_URL.format(year=year) + "|" + json.dumps(BLS[year][family]))


def main() -> None:
    ledger = json.loads(LEDGER.read_text(encoding="utf-8"))
    records = []
    counts = {"MATCH": 0, "OUTSIDE_WINDOW": 0, "PENDING_SOURCE": 0}
    for e in ledger["events"]:
        idx = e["originalIndex"]
        date_et = e["dateEt"]
        utc = e["utc"]
        year = int(date_et[:4])
        md = date_et[5:10]
        family = e["family"]
        rec = {"originalIndex": idx, "family": family,
               "expectedUtc": utc, "archiveUrl": e["archiveUrl"],
               "actualUtc": None, "sourceSha256": None,
               "status": "PENDING_SOURCE"}
        if e["verification"] == "FUTURE_OUTSIDE_FROZEN_WINDOW":
            rec["status"] = "OUTSIDE_WINDOW"
        elif family == "FOMC":
            if md in FOMC_FINAL_DAYS.get(year, []):
                rec["status"] = "MATCH"
                rec["actualUtc"] = utc
                rec["sourceSha256"] = source_hash(year, family)
        elif year in BLS and md in BLS[year].get(family, []):
            rec["status"] = "MATCH"
            rec["actualUtc"] = utc
            rec["sourceSha256"] = source_hash(year, family)
        counts[rec["status"]] += 1
        records.append(rec)

    report = {
        "artifact": "sig-ev-independent-release-audit-v1",
        "partial": True,
        "ledgerPath": str(LEDGER),
        "ledgerSha256": hashlib.sha256(LEDGER.read_bytes()).hexdigest(),
        "allInWindowHeadersMatched": counts["PENDING_SOURCE"] == 0,
        "counts": counts,
        "sources": {
            "bls": "https://www.bls.gov/schedule/{year}/home.htm (2021, 2022, 2024 retrieved; 2023/2025/2026 blocked by host 403)",
            "fomc": FED_URL,
        },
        "records": records,
        "limitation": (
            "PARTIAL audit. 2023, 2025 and 2026 BLS annual schedules were not "
            "retrievable from this sandbox. The corrected EV runner must not "
            "run until every in-window record is MATCH."
        ),
    }
    OUT.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"counts": counts,
                      "allInWindowHeadersMatched": report["allInWindowHeadersMatched"],
                      "out": str(OUT)}, indent=2))
    if counts["PENDING_SOURCE"]:
        sys.exit(2)


if __name__ == "__main__":
    main()
