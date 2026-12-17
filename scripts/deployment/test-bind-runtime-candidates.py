import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("binder", Path(__file__).with_name("bind-runtime-candidates.py"))
binder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(binder)


class BindingTests(unittest.TestCase):
    sha = "a" * 40

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.node = self.root / "node"
        self.ai = self.root / "ai"
        for kind, path in (("node", self.node), ("ai", self.ai)):
            path.mkdir()
            for name in binder.COMPONENTS[kind]:
                value = "synthetic fixture"
                if name == "SOURCE_SHA":
                    value = self.sha
                elif name == "STATUS":
                    value = binder.STATUSES[kind]
                elif name == "TARGET_ABI_SMOKE":
                    value = ("AlmaLinux 9 isolated Node runtime smoke PASS" if kind == "node"
                             else "Native imports PASS\nRelocated preinstalled dependency inventory PASS\nOffline AI health PASS")
                (path / name).write_text(value + "\n")
            self.manifest(path, kind)

    def manifest(self, path, kind):
        (path / "SHA256SUMS").write_text("".join(
            f"{binder.digest(path / name)}  {name}\n" for name in sorted(binder.COMPONENTS[kind])))

    def test_bind_and_keep_candidate_only(self):
        record = binder.bind(self.sha, self.node, self.ai)
        self.assertEqual(record["sourceSha"], self.sha)
        self.assertEqual(record["status"], "CANDIDATE_ONLY_NOT_DEPLOYABLE")
        self.assertEqual(set(record["components"]), {"node", "ai"})

    def test_reject_mixed_revisions_even_with_valid_checksums(self):
        (self.ai / "SOURCE_SHA").write_text("b" * 40)
        self.manifest(self.ai, "ai")
        with self.assertRaisesRegex(ValueError, "revision mismatch"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_tampered_payload(self):
        (self.ai / "ai-runtime.tar.gz").write_text("changed")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_extra_file(self):
        (self.node / ".env").write_text("synthetic fixture")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_missing_manifest_entry(self):
        path = self.node / "SHA256SUMS"
        path.write_text("\n".join(path.read_text().splitlines()[1:]) + "\n")
        with self.assertRaisesRegex(ValueError, "incomplete"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_escaping_manifest_entry(self):
        path = self.node / "SHA256SUMS"
        path.write_text(path.read_text() + f'{"0"*64}  ../external\n')
        with self.assertRaisesRegex(ValueError, "invalid manifest"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_symlink(self):
        p = self.ai / "ai-runtime.tar.gz"
        p.unlink()
        p.symlink_to(self.node / "api.tar.gz")
        with self.assertRaisesRegex(ValueError, "regular file"):
            binder.bind(self.sha, self.node, self.ai)

    def test_reject_missing_smoke_even_with_valid_checksums(self):
        (self.ai / "TARGET_ABI_SMOKE").write_text("no proof")
        self.manifest(self.ai, "ai")
        with self.assertRaisesRegex(ValueError, "missing target smoke"):
            binder.bind(self.sha, self.node, self.ai)

    def write_bound(self):
        manifest = self.root / "bound.json"
        evidence = self.root / "evidence.txt"
        manifest.write_text(json.dumps(binder.bind(self.sha, self.node, self.ai)))
        evidence.write_text("\n".join([
            f"source_sha={self.sha}",
            "packaged_api_startup=PASS",
            "clean_candidate_layout=PASS",
            "launch_contract=PASS",
            "auxiliary_core_restart_rehearsal=PASS",
            "observation_runtime_static_closure=PASS",
            "concurrent_core_services=PASS",
            "ai_paper_scheduler_disabled=PASS",
            "web_login=PASS",
            "admin_route=PASS",
            "api_dependency_readiness=PASS",
            "protected_route_unauthenticated=401",
            "scope=disposable_packaged_schema_restore",
            "network=internal_no_egress",
            "broker_authority=NONE",
            "result=PASS",
            "not_a_production_release_or_rollback_certification=true",
            "backup_sha256=" + "a" * 64,
            "PACKAGED_MIGRATIONS=82:" + "b" * 64,
        ]) + "\n")
        return manifest, evidence

    def test_verify_exact_bound_record_and_evidence(self):
        manifest, evidence = self.write_bound()
        result = binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)
        self.assertEqual(result["status"], "CANDIDATE_ONLY_NOT_DEPLOYABLE")

    def test_refuse_replaced_component_even_with_recomputed_local_manifest(self):
        manifest, evidence = self.write_bound()
        (self.node / "api.tar.gz").write_text("different payload")
        self.manifest(self.node, "node")
        with self.assertRaisesRegex(ValueError, "bound manifest mismatch"):
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_refuse_different_rehearsal_source(self):
        manifest, evidence = self.write_bound()
        evidence.write_text(evidence.read_text().replace(self.sha, "b" * 40))
        with self.assertRaisesRegex(ValueError, "rehearsal evidence mismatch"):
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_refuse_duplicate_evidence(self):
        manifest, evidence = self.write_bound()
        evidence.write_text(evidence.read_text() + "result=PASS\n")
        with self.assertRaisesRegex(ValueError, "invalid rehearsal evidence"):
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_refuse_incomplete_rehearsal(self):
        manifest, evidence = self.write_bound()
        evidence.write_text(evidence.read_text().replace("packaged_api_startup=PASS", "packaged_api_startup=FAIL"))
        with self.assertRaisesRegex(ValueError, "rehearsal evidence mismatch"):
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_prior_rollback_evidence_requires_distinct_revision_and_both_checks(self):
        manifest, evidence = self.write_bound()
        original = evidence.read_text()
        valid = "prior_source_sha=" + "b" * 40 + "\nprior_runtime_rollback=PASS\nprior_compiled_migrations_identical=PASS\n"
        evidence.write_text(original + valid)
        binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)
        for invalid in (valid.replace("b" * 40, self.sha),
                        valid.replace("prior_runtime_rollback=PASS", "prior_runtime_rollback=FAIL"),
                        valid.replace("prior_compiled_migrations_identical=PASS\n", "")):
            evidence.write_text(original + invalid)
            with self.assertRaisesRegex(ValueError, "invalid prior-runtime rollback evidence"):
                binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_prior_packaged_upgrade_rehearsal_evidence(self):
        manifest, evidence = self.write_bound()
        original = evidence.read_text()
        valid = (
            "prior_source_sha=" + "b" * 40 + "\n"
            "prior_runtime_rollback=PASS\n"
            "prior_compiled_migration_prefix=PASS\n"
            "prior_schema_upgrade=PASS\n"
            "prior_upgrade_matches_fresh_install=PASS\n"
            "prior_upgraded_backup_restore=PASS\n"
            "prior_preupgrade_PACKAGED_MIGRATIONS=81:" + "c" * 64 + "\n"
            "prior_upgraded_backup_sha256=" + "d" * 64 + "\n"
        )
        for accepted in (valid, valid.replace("81:" + "c" * 64, "82:" + "b" * 64)):
            evidence.write_text(original + accepted)
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)
        for invalid in (
            valid.replace("prior_compiled_migration_prefix=PASS\n", ""),
            valid.replace("prior_schema_upgrade=PASS\n", ""),
            valid.replace("prior_upgrade_matches_fresh_install=PASS\n", ""),
            valid.replace("prior_upgraded_backup_restore=PASS\n", ""),
            valid.replace("81:" + "c" * 64, "83:" + "c" * 64),
            valid.replace("81:" + "c" * 64, "82:" + "c" * 64),
            valid.replace("81:" + "c" * 64, "81:" + "b" * 64),
            valid.replace("d" * 64, "invalid"),
            valid + "prior_compiled_migrations_identical=PASS\n",
            valid + "legacy_source_sha=" + "c" * 40 + "\n",
        ):
            with self.subTest(invalid=invalid):
                evidence.write_text(original + invalid)
                with self.assertRaises(ValueError):
                    binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_legacy_rebuilt_rollback_evidence_is_complete_and_honest(self):
        manifest, evidence = self.write_bound()
        original = evidence.read_text()
        valid = (
            "legacy_source_sha=" + "b" * 40 + "\n"
            "legacy_source_rebuilt_rollback=PASS\n"
            "legacy_source_schema_fixture=PASS\n"
            "legacy_ai_reuses_unchanged_candidate_package=true\n"
            "actual_production_backup_restored=false\n"
            "legacy_contract_mode=source-advancing\n"
            "legacy_schema_upgrade=PASS\n"
            "legacy_upgrade_matches_fresh_install=PASS\n"
            "legacy_upgraded_backup_restore=PASS\n"
            "legacy_migration_prefix_contract=PASS\n"
            "legacy_ai_engine_identical=PASS\n"
            "legacy_preupgrade_PACKAGED_MIGRATIONS=81:" + "c" * 64 + "\n"
            "legacy_upgraded_backup_sha256=" + "d" * 64 + "\n"
        )
        evidence.write_text(original + valid)
        binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)
        for invalid in (
            valid.replace("b" * 40, self.sha),
            valid.replace("legacy_source_rebuilt_rollback=PASS\n", ""),
            valid.replace("legacy_schema_upgrade=PASS\n", ""),
            valid.replace("legacy_upgrade_matches_fresh_install=PASS\n", ""),
            valid.replace("legacy_upgraded_backup_restore=PASS\n", ""),
            valid.replace("actual_production_backup_restored=false", "actual_production_backup_restored=true"),
            valid + "prior_source_sha=" + "c" * 40 + "\nprior_runtime_rollback=PASS\nprior_compiled_migrations_identical=PASS\n",
        ):
            evidence.write_text(original + invalid)
            with self.assertRaisesRegex(ValueError, "invalid rebuilt legacy rollback evidence"):
                binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_legacy_rejects_misleading_ledger_transition(self):
        manifest, evidence = self.write_bound()
        original = evidence.read_text()
        valid = (
            "legacy_source_sha=" + "c" * 40 + "\n"
            "legacy_source_rebuilt_rollback=PASS\nlegacy_source_schema_fixture=PASS\n"
            "legacy_ai_reuses_unchanged_candidate_package=true\nactual_production_backup_restored=false\n"
            "legacy_contract_mode=source-advancing\nlegacy_schema_upgrade=PASS\n"
            "legacy_upgrade_matches_fresh_install=PASS\nlegacy_upgraded_backup_restore=PASS\n"
            "legacy_migration_prefix_contract=PASS\nlegacy_ai_engine_identical=PASS\n"
            "legacy_upgraded_backup_sha256=" + "d" * 64 + "\n"
        )
        for invalid in ("83:" + "a" * 64, "82:" + "a" * 64, "81:" + "b" * 64):
            evidence.write_text(original + valid + "legacy_preupgrade_PACKAGED_MIGRATIONS=" + invalid + "\n")
            with self.assertRaisesRegex(ValueError, "invalid legacy schema upgrade ledger evidence"):
                binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)

    def test_refuse_duplicate_manifest_key(self):
        manifest, evidence = self.write_bound()
        manifest.write_text(manifest.read_text().replace('"sourceSha":', '"sourceSha": "bad", "sourceSha":'))
        with self.assertRaisesRegex(ValueError, "duplicate bound manifest key"):
            binder.verify_bound(self.sha, self.node, self.ai, manifest, evidence)


if __name__ == "__main__":
    unittest.main()
