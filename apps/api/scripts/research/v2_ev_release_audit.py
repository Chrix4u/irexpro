#!/usr/bin/env python3
"""Resumable public-source audit for the corrected SIG-EV event ledger.

Uses official release headers, not scheduled dates or filename guesses as
evidence. No fallback to fabricated verification. Network errors remain
pending. Run from a research workstation, not the trading VPS. Cache raw
public pages outside the repository; commit only sanitized audit metadata.
"""
import argparse
from collections import Counter
from datetime import datetime, timezone
from hashlib import sha256
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import time
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
MONTH = (r"January|February|March|April|May|June|July|August|"
         r"September|October|November|December")
DATE = rf"(?:{MONTH})\s+\d{{1,2}},\s+\d{{4}}"
BLS = re.compile(
    rf"embargoed\s+until.{{0,180}}?(\d{{1,2}}:\d{{2}})\s*"
    rf"([ap])\.?\s*m\.?\s*\(ET\)\s*(?:[A-Za-z]+,\s*)?({DATE})",
    re.I)
FED = re.compile(r"For release at\s+(\d{1,2}:\d{2})\s*([ap])\.?\s*m\.?\s*ED?T|"
                 r"For release at\s+(\d{1,2}:\d{2})\s*([ap])\.?\s*m\.?\s*EST", re.I)
FED_DATE = re.compile(rf"({DATE})", re.I)
FAMILY_TITLE = {"CPI": "consumer price index", "PPI": "producer price index",
                "EMPLOYMENT_SITUATION": "employment situation"}


class VisibleText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def extract_header(body, family):
    parser = VisibleText()
    parser.feed(body.decode("utf-8", errors="replace"))
    text = re.sub(r"\s+", " ", " ".join(parser.parts))
    if family in FAMILY_TITLE:
        match = BLS.search(text)
        if not match or FAMILY_TITLE[family] not in text[:match.end()+1200].lower():
            return None
        hour, meridiem, date = match.groups()
    elif family == "FOMC":
        # Statement date must be the date nearest the actual release header,
        # not an unrelated meeting/minutes/press-conference date.
        match = FED.search(text)
        if not match or "fomc statement" not in text.lower():
            return None
        dates = list(FED_DATE.finditer(text[max(0, match.start()-240):match.start()]))
        if not dates:
            return None
        date = dates[-1].group(1)
        hour, meridiem = match.group(1, 2) if match.group(1) else match.group(3, 4)
    else:
        return None
    local = datetime.strptime(f"{date} {hour} {meridiem.upper()}M",
                              "%B %d, %Y %I:%M %p").replace(tzinfo=ET)
    return local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def trusted_url(url, family):
    u = urlparse(url)
    if u.scheme != "https" or u.username or u.password or u.port:
        return False
    if family == "FOMC":
        return u.hostname == "www.federalreserve.gov" and bool(
            re.fullmatch(r"/newsevents/pressreleases/monetary\d{8}a\.htm", u.path))
    prefix = {"CPI": "cpi", "PPI": "ppi", "EMPLOYMENT_SITUATION": "empsit"}.get(family)
    return bool(prefix and u.hostname == "www.bls.gov" and
                re.fullmatch(rf"/news\.release/archives/{prefix}_\d{{8}}\.htm", u.path))


def audit_event(event, body):
    actual = extract_header(body, event["family"])
    return {"originalIndex": event["originalIndex"],
            "archiveUrl": event["archiveUrl"], "expectedUtc": event["utc"],
            "actualUtc": actual, "sourceSha256": sha256(body).hexdigest(),
            "status": ("MATCH" if actual == event["utc"] else
                       "DATE_MISMATCH" if actual else "HEADER_UNVERIFIED")}



def reuse_verified_records(report, ledger_hash, events):
    """Reuse only exact-ledger, independently verified source records.
    Never allow a partial report to imply complete coverage by itself.
    """
    if (report.get("artifact") != "sig-ev-independent-release-audit-v1"
            or report.get("ledgerSha256") != ledger_hash):
        raise ValueError("PRIOR_REPORT_LEDGER_MISMATCH")
    expected = {e["originalIndex"]: e for e in events}
    reused, seen = {}, set()
    for r in report.get("records", []):
        i = r.get("originalIndex")
        if i not in expected or i in seen:
            raise ValueError("PRIOR_REPORT_IDENTITY_MISMATCH")
        seen.add(i)
        e = expected[i]
        if (r.get("archiveUrl") != e["archiveUrl"] or
                r.get("expectedUtc") != e["utc"]):
            raise ValueError("PRIOR_REPORT_SOURCE_MISMATCH")
        if r.get("status") == "MATCH":
            if (r.get("actualUtc") != e["utc"] or
                    not isinstance(r.get("sourceSha256"), str) or
                    not re.fullmatch(r"[a-f0-9]{64}", r["sourceSha256"])):
                raise ValueError("PRIOR_REPORT_HEADER_UNVERIFIED")
            reused[i] = r
    return reused


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ledger", type=Path, required=True)
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--max-downloads", type=int, default=20)
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--prior-report", type=Path, action="append", default=[])
    args = ap.parse_args()
    if not 0 <= args.max_downloads <= 225:
        ap.error("max-downloads must be 0..225")
    raw = args.ledger.read_bytes()
    events = json.loads(raw)["events"]
    if len(events) != 225 or len({e["originalIndex"] for e in events}) != 225:
        raise SystemExit("LEDGER_IDENTITY_INVALID")
    prior = {}
    for report_path in args.prior_report:
        for i, record in reuse_verified_records(json.loads(report_path.read_text()),
                                                 sha256(raw).hexdigest(), events).items():
            if i in prior and prior[i] != record:
                raise SystemExit("CONFLICTING_PRIOR_REPORT_RECORDS")
            prior[i] = record
    args.cache.mkdir(parents=True, exist_ok=True)
    records, downloads = [], 0
    suspended_hosts = set()
    for event in events:
        url = event["archiveUrl"]
        base = {"originalIndex": event["originalIndex"], "archiveUrl": url,
                "expectedUtc": event["utc"]}
        if event["verification"] == "FUTURE_OUTSIDE_FROZEN_WINDOW":
            records.append({**base, "status": "OUTSIDE_WINDOW"})
            continue
        if not trusted_url(url, event["family"]):
            records.append({**base, "status": "UNTRUSTED_URL"})
            continue
        if event["originalIndex"] in prior:
            records.append(prior[event["originalIndex"]])
            continue
        p = args.cache / (sha256(url.encode()).hexdigest() + ".html")
        try:
            if not p.exists():
                host = urlparse(url).hostname
                if host in suspended_hosts:
                    records.append({**base, "status": "HOST_ACCESS_DEFERRED"})
                    continue
                if args.offline or downloads >= args.max_downloads:
                    records.append({**base, "status": "PENDING_SOURCE"})
                    continue
                downloads += 1
                try:
                    req = Request(url, headers={"User-Agent": "iRexPro research calendar audit/1.0"})
                    with urlopen(req, timeout=15) as response:
                        if response.geturl() != url:
                            raise ValueError("unexpected redirect")
                        body = response.read(8_000_001)
                    if len(body) > 8_000_000:
                        raise ValueError("oversize")
                    p.write_bytes(body)
                except HTTPError as exc:
                    if exc.code in (403, 429, 503):
                        suspended_hosts.add(host)
                    raise
                finally:
                    time.sleep(1.5)
            records.append(audit_event(event, p.read_bytes()))
        except (OSError, ValueError) as exc:
            records.append({**base, "status": "SOURCE_UNAVAILABLE",
                            "errorType": type(exc).__name__})
    counts = dict(Counter(r["status"] for r in records))
    # This is only date-header verification, not a completeness audit.
    result = {"artifact": "sig-ev-independent-release-audit-v1",
              "ledgerSha256": sha256(raw).hexdigest(), "counts": counts,
              "reusedVerifiedRecords": len(prior),
              "allInWindowHeadersMatched": counts.get("MATCH", 0) == 224
              and counts.get("OUTSIDE_WINDOW", 0) == 1,
              "records": records}
    with args.out.open("x", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
        f.write("\n")
    print(json.dumps(counts, sort_keys=True))
    return 0 if result["allInWindowHeadersMatched"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
