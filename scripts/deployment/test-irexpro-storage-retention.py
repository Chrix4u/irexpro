import base64
import csv
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import time
import os
import unittest

spec = importlib.util.spec_from_file_location(
    "retention", Path(__file__).with_name("irexpro-storage-retention.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def fixture(self):
        p = self.root / "irexpro-ruff-ci.Test"
        p.mkdir()
        dist = p / "ruff-0.7.4.dist-info"
        dist.mkdir()
        (p / "bin").mkdir()
        file = p / "bin" / "ruff"
        file.write_bytes(b"test binary")
        digest = base64.urlsafe_b64encode(hashlib.sha256(file.read_bytes()).digest()).decode().rstrip("=")
        with (dist / "RECORD").open("w", newline="") as handle:
            csv.writer(handle).writerows([
                ["../../bin/ruff", "sha256=" + digest, str(file.stat().st_size)],
                [dist.name + "/RECORD", "", ""],
            ])
        old = time.time() - 8 * 86400
        os.utime(p, (old, old))
        return p

    def test_valid_pip_target_bin_relocation(self):
        p = self.fixture()
        actual, entries, empty = module.classify(self.root, p.name)
        self.assertEqual(actual, p)
        self.assertFalse(empty)
        self.assertIn(p / "bin/ruff", entries)

    def test_modified_record_and_unlisted_file_refused(self):
        p = self.fixture()
        (p / "bin/ruff").write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "package file changed"):
            module.classify(self.root, p.name)

    def test_unique_file_refused(self):
        p = self.fixture()
        (p / "private-note").write_text("not a dependency")
        old = time.time() - 8 * 86400
        os.utime(p, (old, old))
        with self.assertRaisesRegex(ValueError, "unlisted"):
            module.classify(self.root, p.name)

    def test_symlink_refused(self):
        p = self.fixture()
        (p / "extra").symlink_to("/etc")
        old = time.time() - 8 * 86400
        os.utime(p, (old, old))
        with self.assertRaisesRegex(ValueError, "unexpected file type"):
            module.classify(self.root, p.name)

    def test_unsafe_record_path_refused(self):
        p = self.fixture()
        for rel in ("../secret", "/etc/passwd", "../../bin/../secret"):
            with self.assertRaises(ValueError):
                module.record_path(p, rel)

    def test_empty_packaging_only(self):
        p = self.root / "irexpro-apk-437"
        p.mkdir()
        (p / "empty").mkdir()
        old = time.time() - 8 * 86400
        os.utime(p, (old, old))
        self.assertTrue(module.classify(self.root, p.name)[2])
        (p / "empty" / "actual.apk").write_bytes(b"artifact")
        with self.assertRaisesRegex(ValueError, "contains files"):
            module.classify(self.root, p.name)

    def test_unapproved_and_fresh_paths_refused(self):
        for name in ("../other", "other-project-cache", "irexpro-restore"):
            with self.assertRaises(ValueError):
                module.classify(self.root, name)
        p = self.root / "irexpro-apk-main"
        p.mkdir()
        with self.assertRaisesRegex(ValueError, "too recent"):
            module.classify(self.root, p.name)


if __name__ == "__main__":
    unittest.main()
