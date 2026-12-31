import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("verify-hosted-maintenance-layout.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
SHA = "a" * 40

MAINTENANCE_SOURCES = (
    "production-maintenance-orchestrator.cjs",
    "maintenance-verify.cjs",
    "maintenance-drain-audit.cjs",
    "maintenance-runtime-paths.cjs",
    "migration-ledger-contract.cjs",
    "native-demo-repair-transaction.cjs",
    "historical-demo-closure-observations.cjs",
    "plan-native-demo-order-repair.cjs",
    "plan-historical-settlement-repair.cjs",
    "measure-service-probes.cjs",
    "verify-hosted-maintenance-layout.py",
    "managed-proxy-render.py",
)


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
        for path in ("api/node_modules", "ai/deps", "release-evidence", "web/apps/web", "admin/apps/admin", "ai/app"):
            (self.root / path).mkdir(parents=True, exist_ok=True)
        self.maintenance = self.root / "api/maintenance"
        self.maintenance.mkdir()
        for name in MAINTENANCE_SOURCES:
            (self.maintenance / name).write_text("/* fixture */\n")
        (self.maintenance / "MAINTENANCE_RUNTIME.json").write_text(json.dumps({
            "sourceSha": SHA, "status": "MAINTENANCE_CODE_ONLY_NOT_ENABLED",
            "entrypoints": list(MAINTENANCE_SOURCES),
            "files": [{"name": n, "sha256": hashlib.sha256(b"/* fixture */\n").hexdigest()}
                      for n in MAINTENANCE_SOURCES]}))
        (self.root / "SOURCE_SHA").write_text(SHA)
        (self.root / "STATUS").write_text("CANDIDATE_ONLY_NOT_DEPLOYABLE")
        (self.root / "launch-plan.json").write_text(json.dumps({"sourceSha": SHA}))
        self.receipt = self.root / "release-evidence/INSTALLATION.json"
        self.receipt.write_text(json.dumps({"sourceSha": SHA, "runId": 123,
            "status": "AUTHENTICATED_STAGED_NOT_ACTIVATED"}))

    def test_actual_layout_without_source_checkout(self):
        self.assertFalse((self.root / "apps/api").exists())
        self.assertFalse((self.root / "scripts/deployment").exists())
        r = m.inspect(self.root, SHA, 123)
        self.assertEqual(r["compiledRelativeRoot"], "api/dist")
        self.assertEqual(r["maintenanceBundleEntries"], len(MAINTENANCE_SOURCES))
        self.assertGreaterEqual(r["compiledMigrationFiles"], len(m.MIGRATIONS))
        self.assertFalse(r["databaseMigrationsApplied"])
        self.assertFalse(r["productionActivationVerified"])
        self.assertFalse(r["requiresSeparateReviewedOperatorSource"])

    def test_missing_migration(self):
        (self.root / "api/dist/database/migrations" / m.MIGRATIONS[-1]).unlink()
        with self.assertRaises(ValueError):
            m.inspect(self.root, SHA, 123)

    def test_missing_compatibility_migration_placeholder(self):
        # The production ledger record BackfillBrokerCloseBarrierReasons1793495100000
        # must have its compiled placeholder in every candidate.
        (self.root / "api/dist/database/migrations" / m.MIGRATIONS[0]).unlink()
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

    def test_repository_checkout_layout_refused(self):
        (self.root / "apps/api").mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "repository checkout"):
            m.inspect(self.root, SHA, 123)

    def test_tampered_maintenance_script_refused(self):
        (self.maintenance / "maintenance-verify.cjs").write_text("/* tampered */\n")
        with self.assertRaisesRegex(ValueError, "maintenance script digest mismatch"):
            m.inspect(self.root, SHA, 123)

    def test_missing_maintenance_script_refused(self):
        (self.maintenance / "measure-service-probes.cjs").unlink()
        with self.assertRaisesRegex(ValueError, "maintenance"):
            m.inspect(self.root, SHA, 123)

    def test_maintenance_bundle_without_manifest_refused(self):
        (self.maintenance / "MAINTENANCE_RUNTIME.json").unlink()
        with self.assertRaisesRegex(ValueError, "MAINTENANCE_RUNTIME.json"):
            m.inspect(self.root, SHA, 123)


if __name__ == "__main__":
    unittest.main()
