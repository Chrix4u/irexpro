import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("preflight", Path(__file__).with_name("private-runtime-preflight.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class PrivatePreflightTests(unittest.TestCase):
    sha = "a" * 40

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.record = {"schema": 1, "sourceSha": self.sha, "configuration": {
            "api": self.fixture("api.env"), "ai": self.fixture("ai.env")},
            "models": [self.fixture("synthetic-model.json")]}
        self.save()

    def fixture(self, name):
        p = self.root / name
        p.write_bytes(b"synthetic fixture only")
        p.chmod(0o600)
        return {"file": name, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}

    def save(self):
        p = self.root / "inventory.json"
        p.write_text(json.dumps(self.record))
        p.chmod(0o600)

    def verify(self):
        return preflight.verify(self.root, "inventory.json", self.sha)

    def test_valid_private_inventory(self):
        r = self.verify()
        self.assertEqual(r["configurationFilesVerified"], 2)
        self.assertEqual(r["modelFilesVerified"], 1)
        self.assertEqual(r["status"], "LOCAL_INTEGRITY_ONLY_NOT_DEPLOYABLE")
        self.assertNotIn("sha256", str(r))

    def test_group_writable_configuration(self):
        (self.root / "ai.env").chmod(0o660)
        with self.assertRaisesRegex(ValueError, "owner-only"):
            self.verify()

    def test_changed_model(self):
        (self.root / "synthetic-model.json").write_text("changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            self.verify()

    def test_missing_model_inventory(self):
        self.record["models"] = []
        self.save()
        with self.assertRaisesRegex(ValueError, "explicit model"):
            self.verify()

    def test_revision_mismatch(self):
        self.record["sourceSha"] = "b" * 40
        self.save()
        with self.assertRaisesRegex(ValueError, "revision"):
            self.verify()

    def test_traversal_refused(self):
        self.record["models"][0]["file"] = "../outside"
        self.save()
        with self.assertRaisesRegex(ValueError, "reference"):
            self.verify()

    def test_symlink_refused(self):
        (self.root / "alias").symlink_to(self.root / "synthetic-model.json")
        self.record["models"][0]["file"] = "alias"
        self.save()
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.verify()

    def test_duplicate_model_refused(self):
        self.record["models"].append(self.record["models"][0])
        self.save()
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.verify()

    def test_duplicate_inventory_key_refused(self):
        p = self.root / "inventory.json"
        p.write_text(p.read_text().replace('"schema":', '"schema": 1, "schema":'))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
