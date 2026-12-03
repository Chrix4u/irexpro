import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("verify-hosted-maintenance-layout.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
SHA = "a" * 40

class LayoutTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / SHA
        self.root.mkdir()
        for path in (*m.REQUIRED, *("api/dist/database/migrations/" + x for x in m.MIGRATIONS)):
            p = self.root / path
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("fixture")
        for path in ("api/node_modules", "ai/deps", "release-evidence"):
            (self.root / path).mkdir()
        (self.root / "SOURCE_SHA").write_text(SHA)
        (self.root / "STATUS").write_text("CANDIDATE_ONLY_NOT_DEPLOYABLE")
        self.receipt = self.root / "release-evidence/INSTALLATION.json"
        self.receipt.write_text(json.dumps({"sourceSha": SHA, "runId": 123,
            "status": "AUTHENTICATED_STAGED_NOT_ACTIVATED"}))

    def test_actual_layout_without_source_checkout(self):
        self.assertFalse((self.root / "apps/api").exists())
        self.assertFalse((self.root / "scripts/deployment").exists())
        r = m.inspect(self.root, SHA, 123)
        self.assertEqual(r["compiledRelativeRoot"], "api/dist")
        self.assertFalse(r["databaseMigrationsApplied"])
        self.assertFalse(r["productionActivationVerified"])

    def test_missing_migration(self):
        (self.root / "api/dist/database/migrations" / m.MIGRATIONS[-1]).unlink()
        with self.assertRaises(ValueError):
            m.inspect(self.root, SHA, 123)

    def test_wrong_run(self):
        with self.assertRaisesRegex(ValueError, "receipt mismatch"):
            m.inspect(self.root, SHA, 456)

    def test_symlinked_compiled_entry_refused(self):
        p = self.root / "api/dist/main.js"
        p.unlink()
        p.symlink_to(self.root / "api/dist/database/data-source.js")
        with self.assertRaises(ValueError):
            m.inspect(self.root, SHA, 123)

    def test_not_activated_marker(self):
        (self.root / "STATUS").write_text("ACTIVE")
        with self.assertRaisesRegex(ValueError, "marker"):
            m.inspect(self.root, SHA, 123)

if __name__ == "__main__":
    unittest.main()
