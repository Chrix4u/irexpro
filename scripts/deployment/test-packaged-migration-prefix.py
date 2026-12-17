#!/usr/bin/env python3
"""Regression coverage for exact predecessor compiled-migration prefix."""
import importlib.util
import shutil
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "prefix", Path(__file__).with_name("verify-packaged-migration-prefix.py"))
prefix = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(prefix)


class PackagedPrefixTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.prior = Path(self.temp.name) / "prior"
        self.candidate = Path(self.temp.name) / "candidate"
        self.old = self.prior / "api/dist/database/migrations"
        self.new = self.candidate / "api/dist/database/migrations"
        self.old.mkdir(parents=True)
        for i in range(20):
            (self.old / f"{1750800000000 + i * 10}-Migration{i}.js").write_text(f"migration {i}")
        shutil.copytree(self.old, self.new)

    def test_identical_and_append_only(self):
        self.assertEqual(prefix.verify_prefix(self.prior, self.candidate), (20, 20))
        (self.new / "1750800000200-AddTable.js").write_text("new")
        self.assertEqual(prefix.verify_prefix(self.prior, self.candidate), (20, 21))

    def test_changed_existing_bytes(self):
        (self.new / "1750800000000-Migration0.js").write_text("changed")
        with self.assertRaisesRegex(ValueError, "unchanged candidate prefix"):
            prefix.verify_prefix(self.prior, self.candidate)

    def test_missing_migration_even_with_replacement(self):
        (self.new / "1750800000000-Migration0.js").unlink()
        (self.new / "1750800000200-Replacement.js").write_text("new")
        with self.assertRaises(ValueError):
            prefix.verify_prefix(self.prior, self.candidate)

    def test_inserted_history(self):
        (self.new / "1750800000005-Backfill.js").write_text("new")
        with self.assertRaisesRegex(ValueError, "unchanged candidate prefix"):
            prefix.verify_prefix(self.prior, self.candidate)

    def test_duplicate_timestamp(self):
        (self.new / "1750800000200-New.js").write_text("new")
        (self.new / "1750800000200-Duplicate.js").write_text("new")
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            prefix.verify_prefix(self.prior, self.candidate)

    def test_preserve_historical_timestamp_tie(self):
        for directory in (self.old, self.new):
            (directory / "1750800000010-HistoricalTie.js").write_text("old")
        self.assertEqual(prefix.verify_prefix(self.prior, self.candidate), (21, 21))
        (self.new / "1750800000200-New.js").write_text("new")
        self.assertEqual(prefix.verify_prefix(self.prior, self.candidate), (21, 22))

    def test_no_new_tie_at_predecessor_boundary(self):
        (self.new / "1750800000190-ZNew.js").write_text("new")
        with self.assertRaisesRegex(ValueError, "follow predecessor"):
            prefix.verify_prefix(self.prior, self.candidate)

    def test_unexpected_file(self):
        (self.new / "helper.js").write_text("new")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            prefix.verify_prefix(self.prior, self.candidate)


if __name__ == "__main__":
    unittest.main()
