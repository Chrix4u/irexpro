"""Offline regression tests: no real broker, network or account data."""
import unittest
from v2_ev_release_audit import (extract_header, audit_event, trusted_url,
                                 reuse_verified_records)


class ReleaseAuditTests(unittest.TestCase):
    def test_bls_winter(self):
        data = b"""<h1>Producer Price Index News Release</h1>
        <pre>Transmission of material in this release is embargoed until
        USDL 22-2267
        8:30 a.m. (ET) Friday, December 9, 2022
        PRODUCER PRICE INDEXES - NOVEMBER 2022</pre>"""
        self.assertEqual(extract_header(data, "PPI"), "2022-12-09T13:30:00Z")
        event = {"originalIndex": 0, "family": "PPI",
                 "archiveUrl": "https://www.bls.gov/news.release/archives/ppi_12092022.htm",
                 "utc": "2022-12-13T13:30:00Z"}
        self.assertEqual(audit_event(event, data)["status"], "DATE_MISMATCH")
        event["utc"] = "2022-12-09T13:30:00Z"
        self.assertEqual(audit_event(event, data)["status"], "MATCH")

    def test_bls_summer(self):
        data = b"""<h1>Consumer Price Index News Release</h1><p>Embargoed until
        8:30 a.m. (ET) Wednesday, July 13, 2022</p>"""
        self.assertEqual(extract_header(data, "CPI"), "2022-07-13T12:30:00Z")

    def test_fed_summer_and_winter(self):
        for date, zone, expected in (
            ("November 02, 2022", "EDT", "2022-11-02T18:00:00Z"),
            ("December 14, 2022", "EST", "2022-12-14T19:00:00Z"),
        ):
            data = f"<p>{date}</p><h1>Federal Reserve issues FOMC statement</h1><p>For release at 2:00 p.m. {zone}</p>".encode()
            self.assertEqual(extract_header(data, "FOMC"), expected)

    def test_missing_header_not_verified(self):
        self.assertIsNone(extract_header(b"403 Access Denied", "PPI"))
        self.assertIsNone(extract_header(b"Next release December 9, 2022 at 8:30 a.m.", "PPI"))

    def test_prior_report_is_bound_to_exact_ledger_and_event_identity(self):
        event = {"originalIndex": 1, "family": "PPI",
                 "archiveUrl": "https://www.bls.gov/news.release/archives/ppi_12092022.htm",
                 "utc": "2022-12-09T13:30:00Z"}
        record = {"originalIndex": 1, "archiveUrl": event["archiveUrl"],
                  "expectedUtc": event["utc"], "actualUtc": event["utc"],
                  "sourceSha256": "a"*64, "status": "MATCH"}
        report = {"artifact": "sig-ev-independent-release-audit-v1",
                  "ledgerSha256": "b"*64, "records": [record]}
        self.assertEqual(reuse_verified_records(report, "b"*64, [event]), {1: record})
        with self.assertRaisesRegex(ValueError, "LEDGER_MISMATCH"):
            reuse_verified_records(report, "c"*64, [event])
        with self.assertRaisesRegex(ValueError, "IDENTITY_MISMATCH"):
            reuse_verified_records({**report, "records": [record, record]},
                                   "b"*64, [event])
        with self.assertRaisesRegex(ValueError, "HEADER_UNVERIFIED"):
            reuse_verified_records({**report, "records": [{**record, "actualUtc": "wrong"}]},
                                   "b"*64, [event])

    def test_only_official_family_urls(self):
        self.assertTrue(trusted_url("https://www.bls.gov/news.release/archives/ppi_12092022.htm", "PPI"))
        self.assertFalse(trusted_url("https://www.bls.gov/news.release/archives/cpi_12092022.htm", "PPI"))
        self.assertFalse(trusted_url("https://www.bls.gov.example.com/news.release/archives/ppi_12092022.htm", "PPI"))
        self.assertFalse(trusted_url("http://www.bls.gov/news.release/archives/ppi_12092022.htm", "PPI"))


if __name__ == "__main__":
    unittest.main()
