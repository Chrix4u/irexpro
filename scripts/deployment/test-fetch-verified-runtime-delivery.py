import copy
import hashlib
import importlib.util
import os
import shutil
import subprocess
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location(
    "delivery", Path(__file__).with_name("fetch-verified-runtime-delivery.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
SHA = "a" * 40


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.run_record = dict(id=123, head_sha=SHA, head_branch="main", event="push",
                               status="completed", conclusion="success", path=d.WORKFLOW,
                               repository={"full_name": d.REPO},
                               head_repository={"full_name": d.REPO})
        self.artifacts = dict(total_count=3, artifacts=[
            dict(id=i + 1, name="irexpro-" + kind + "-runtime-candidate-" + SHA,
                 expired=False, size_in_bytes=10, digest="sha256:" + "b" * 64)
            for i, kind in enumerate(("node", "ai"))] + [
                dict(id=3, name="irexpro-combined-runtime-manifest-" + SHA,
                     expired=False, size_in_bytes=10, digest="sha256:" + "b" * 64)])

    def test_exact_main_run(self):
        d.validate_run(self.run_record, SHA, 123, SHA)

    def test_pr_manual_failed_stale_wrong_repo_runs_refused(self):
        for changes in (dict(event="pull_request"), dict(event="workflow_dispatch"),
                        dict(conclusion="failure"), dict(status="in_progress"),
                        dict(path="other.yml"), dict(head_sha="c" * 40),
                        dict(head_repository={"full_name": "other/fork"})):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                d.validate_run({**self.run_record, **changes}, SHA, 123, SHA)
        with self.assertRaises(ValueError):
            d.validate_run(self.run_record, SHA, 123, "d" * 40)

    def test_exact_artifacts(self):
        self.assertEqual(set(d.select_artifacts(self.artifacts, SHA)), {"node", "ai", "manifest"})

    def test_missing_duplicate_expired_bad_digest_and_size(self):
        for change in (dict(expired=True), dict(digest=None), dict(size_in_bytes=0),
                       dict(name="wrong-revision"), dict(id=2)):
            bad = copy.deepcopy(self.artifacts)
            bad["artifacts"][0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                d.select_artifacts(bad, SHA)
        bad = copy.deepcopy(self.artifacts)
        bad["artifacts"].append(bad["artifacts"][0])
        bad["total_count"] += 1
        with self.assertRaises(ValueError):
            d.select_artifacts(bad, SHA)

    def archive(self, root, entries):
        p = root / "test.zip"
        with zipfile.ZipFile(p, "w") as z:
            for name in entries:
                z.writestr(name, "fixture")
        return p, {"size_in_bytes": p.stat().st_size,
                   "digest": "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()}

    def test_zip_exact_regular_members(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            p, meta = self.archive(root, d.MEMBERS["manifest"])
            d.extract_zip(p, root / "out", meta, "manifest")
            self.assertEqual({x.name for x in (root / "out").iterdir()}, d.MEMBERS["manifest"])

    def test_private_creation_ignores_permissive_umask(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = os.umask(0)
            try:
                with d.open_private(root / "receipt", text=True) as stream:
                    stream.write("fixture")
                self.assertEqual(stat.S_IMODE((root / "receipt").stat().st_mode), 0o600)
                p, meta = self.archive(root, d.MEMBERS["manifest"])
                d.extract_zip(p, root / "out", meta, "manifest")
                for file in (root / "out").iterdir():
                    self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
                with self.assertRaises(FileExistsError):
                    d.open_private(root / "receipt")
            finally:
                os.umask(old)

    @unittest.skipUnless(shutil.which("setfacl"), "POSIX ACL tool unavailable")
    def test_private_creation_with_inherited_default_acl(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            subprocess.run(["setfacl", "-m", "d:u::rwx,d:g::rwx,d:o::r-x", str(root)], check=True)
            with d.open_private(root / "receipt", text=True) as stream:
                stream.write("fixture")
            self.assertEqual(stat.S_IMODE((root / "receipt").stat().st_mode), 0o600)
            p, meta = self.archive(root, d.MEMBERS["manifest"])
            d.extract_zip(p, root / "out", meta, "manifest")
            for file in (root / "out").iterdir():
                self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)

    def test_zip_tampering_and_traversal(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            p, meta = self.archive(root, d.MEMBERS["manifest"])
            with self.assertRaises(ValueError):
                d.extract_zip(p, root / "out", {**meta, "digest": "sha256:" + "0" * 64}, "manifest")
            p, meta = self.archive(root, ["../escape", "runtime-manifest.json"])
            with self.assertRaises(ValueError):
                d.extract_zip(p, root / "out", meta, "manifest")
            self.assertFalse((root / "out").exists())

    def test_zip_symlink_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            link = zipfile.ZipInfo("runtime-manifest.json")
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            p = root / "test.zip"
            with zipfile.ZipFile(p, "w") as z:
                z.writestr(link, "../escape")
                z.writestr("packaged-schema-evidence.txt", "fixture")
            meta = {"size_in_bytes": p.stat().st_size,
                    "digest": "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()}
            with self.assertRaises(ValueError):
                d.extract_zip(p, root / "out", meta, "manifest")


if __name__ == "__main__":
    unittest.main()
