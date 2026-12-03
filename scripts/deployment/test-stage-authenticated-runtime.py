import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "installer", Path(__file__).with_name("stage-authenticated-runtime.py"))
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)
SHA = "a" * 40
RUN = 123


class AuthenticatedInstallTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "delivery"
        self.releases = self.root / "releases"
        old_mask = os.umask(0o077)
        self.addCleanup(os.umask, old_mask)
        self.source.mkdir(mode=0o700)
        self.releases.mkdir(mode=0o700)
        self.old = self.releases / ("b" * 40)
        self.old.mkdir(mode=0o700)
        (self.old / "sentinel").write_text("unchanged")
        (self.releases / "current").symlink_to(self.old.name)
        self.fixture()
        self.chosen = {k: {"id": i + 1, "digest": "sha256:" + str(i + 1) * 64}
                       for i, k in enumerate(("node", "ai", "manifest"))}
        self.receipt = {"sourceSha": SHA, "runId": RUN, "artifacts": self.chosen,
                        "status": "AUTHENTICATED_DELIVERY_NOT_ACTIVATED"}
        (self.source / "DELIVERY.json").write_text(json.dumps(self.receipt))
        p = patch.object(s.delivery, "api_json", return_value={})
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(s.delivery, "main_sha", return_value=SHA)
        self.main_sha = p.start()
        self.addCleanup(p.stop)
        p = patch.object(s.delivery, "validate_run")
        self.validate_run = p.start()
        self.addCleanup(p.stop)
        p = patch.object(s.delivery, "select_artifacts", return_value=self.chosen)
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(s.delivery, "attest")
        self.attest = p.start()
        self.addCleanup(p.stop)
        p = patch.object(s.abi, "verify", return_value={"status": "SYNTHETIC_TARGET_ABI_PASS"})
        self.abi = p.start()
        self.addCleanup(p.stop)
        # External attestation/run metadata are synthetic fixtures only.
        # Real binder, archive extraction and service contract are exercised.

    def fixture(self):
        binder = s.stager.binder
        for kind, names in binder.COMPONENTS.items():
            directory = self.source / kind
            directory.mkdir(mode=0o700)
            for name in names:
                if name.endswith(".tar.gz"):
                    continue
                value = "fixture"
                if name == "SOURCE_SHA":
                    value = SHA
                elif name == "STATUS":
                    value = binder.STATUSES[kind]
                elif name == "TARGET_ABI_SMOKE":
                    value = ("AlmaLinux 9 isolated Node runtime smoke PASS" if kind == "node"
                             else "Native imports PASS\nRelocated preinstalled dependency inventory PASS\nOffline AI health PASS")
                (directory / name).write_text(value)
        for service, (kind, name, entry, required) in s.stager.LAYOUT.items():
            with tarfile.open(self.source / kind / name, "w:gz") as archive:
                for filename in (entry, required):
                    if filename == "deps" or filename.endswith("/static"):
                        filename += "/fixture"
                    item = tarfile.TarInfo(filename)
                    item.size = 2
                    item.mode = 0o600
                    archive.addfile(item, io.BytesIO(b"ok"))
                if name == "api.tar.gz":
                    # The packaged api component must carry the authenticated
                    # maintenance bundle (hosted layout integration contract).
                    for filename in s.stager.API_MAINTENANCE:
                        item = tarfile.TarInfo(filename)
                        item.size = 2
                        item.mode = 0o600
                        archive.addfile(item, io.BytesIO(b"ok"))
                    item = tarfile.TarInfo("package.json")
                    item.size = 2
                    item.mode = 0o600
                    archive.addfile(item, io.BytesIO(b"ok"))
        for kind, names in binder.COMPONENTS.items():
            directory = self.source / kind
            (directory / "SHA256SUMS").write_text("".join(
                f"{binder.digest(directory / name)}  {name}\n" for name in sorted(names)))
        manifest = self.source / "manifest"
        manifest.mkdir(mode=0o700)
        (manifest / "runtime-manifest.json").write_text(json.dumps(
            binder.bind(SHA, self.source / "node", self.source / "ai")))
        fields = {
            "source_sha": SHA, "packaged_api_startup": "PASS",
            "clean_candidate_layout": "PASS", "launch_contract": "PASS",
            "auxiliary_core_restart_rehearsal": "PASS",
            "observation_runtime_static_closure": "PASS",
            "concurrent_core_services": "PASS", "ai_paper_scheduler_disabled": "PASS",
            "web_login": "PASS", "admin_route": "PASS", "api_dependency_readiness": "PASS",
            "protected_route_unauthenticated": "401",
            "scope": "disposable_packaged_schema_restore", "network": "internal_no_egress",
            "broker_authority": "NONE", "result": "PASS",
            "not_a_production_release_or_rollback_certification": "true",
            "backup_sha256": "d" * 64, "PACKAGED_MIGRATIONS": "82:" + "e" * 64,
        }
        (manifest / "packaged-schema-evidence.txt").write_text(
            "".join(f"{k}={v}\n" for k, v in fields.items()))

    def assert_old_intact(self):
        self.assertEqual((self.releases / "current").resolve(), self.old)
        self.assertEqual((self.old / "sentinel").read_text(), "unchanged")
        self.assertFalse(any(self.releases.glob(".install-*")))

    def test_installs_complete_inactive_release(self):
        result = s.install(self.source, self.releases, SHA, RUN)
        target = self.releases / SHA
        self.assertEqual(result["status"], "AUTHENTICATED_STAGED_NOT_ACTIVATED")
        self.assertEqual((target / "SOURCE_SHA").read_text().strip(), SHA)
        self.assertEqual((target / "STATUS").read_text().strip(), "CANDIDATE_ONLY_NOT_DEPLOYABLE")
        self.assertEqual(s.contract.load(target, SHA)["sourceSha"], SHA)
        self.assertEqual(self.attest.call_count, 2)
        self.assertEqual(self.validate_run.call_count, 1)
        self.assertEqual(self.main_sha.call_count, 2)
        self.assert_old_intact()

    def test_target_abi_mismatch_refused_before_install(self):
        self.abi.side_effect = ValueError("target ABI mismatch")
        with self.assertRaisesRegex(ValueError, "target ABI mismatch"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assertFalse((self.releases / SHA).exists())
        self.assert_old_intact()

    def test_receipt_mismatch_refused(self):
        (self.source / "DELIVERY.json").write_text(json.dumps({**self.receipt, "runId": 999}))
        with self.assertRaisesRegex(ValueError, "receipt"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assertFalse((self.releases / SHA).exists())
        self.assert_old_intact()

    def test_tampered_component_refused(self):
        with (self.source / "node/api.tar.gz").open("ab") as stream:
            stream.write(b"changed")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assertFalse((self.releases / SHA).exists())
        self.assert_old_intact()

    def test_main_advances_after_extraction(self):
        self.main_sha.side_effect = [SHA, "c" * 40]
        with self.assertRaisesRegex(ValueError, "main changed"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assertFalse((self.releases / SHA).exists())
        self.assert_old_intact()

    def test_existing_destination_is_never_replaced(self):
        (self.releases / SHA).mkdir()
        (self.releases / SHA / "sentinel").write_text("keep")
        with self.assertRaisesRegex(ValueError, "already present"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assertEqual((self.releases / SHA / "sentinel").read_text(), "keep")
        self.assert_old_intact()

    def test_alias_and_overlapping_roots_refused(self):
        alias = self.root / "alias"
        alias.symlink_to(self.source, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "canonical"):
            s.install(alias, self.releases, SHA, RUN)
        nested = self.source / "nested"
        nested.mkdir()
        with self.assertRaisesRegex(ValueError, "disjoint"):
            s.install(self.source, nested, SHA, RUN)
        self.assert_old_intact()

    def test_private_file_requirement(self):
        (self.source / "DELIVERY.json").chmod(0o644)
        with self.assertRaisesRegex(ValueError, "private"):
            s.install(self.source, self.releases, SHA, RUN)
        self.assert_old_intact()

    def test_shared_lock_refuses_concurrent_installation(self):
        with s.stage_lock(self.releases):
            with self.assertRaises(BlockingIOError):
                s.install(self.source, self.releases, SHA, RUN)
        self.assertFalse((self.releases / SHA).exists())
        self.assert_old_intact()


if __name__ == "__main__":
    unittest.main()
