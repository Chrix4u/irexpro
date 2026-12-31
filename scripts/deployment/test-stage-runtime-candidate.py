import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "installer", Path(__file__).with_name("stage-runtime-candidate.py"))
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class CandidateLayoutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = self.root / "sample.tar.gz"

    def make_archive(self, name="app/main.py", kind=tarfile.REGTYPE, linkname=""):
        with tarfile.open(self.archive, "w:gz") as target:
            item = tarfile.TarInfo(name)
            item.type = kind
            item.linkname = linkname
            if kind == tarfile.REGTYPE:
                item.size = 2
                target.addfile(item, io.BytesIO(b"ok"))
            else:
                target.addfile(item)

    def test_regular_file(self):
        self.make_archive()
        installer.extract_component(self.archive, self.root / "installed")
        self.assertEqual((self.root / "installed/app/main.py").read_bytes(), b"ok")

    def test_traversal(self):
        self.make_archive("../escape")
        with self.assertRaises(ValueError):
            installer.extract_component(self.archive, self.root / "installed")
        self.assertFalse((self.root / "escape").exists())

    def test_config_rejected(self):
        self.make_archive("app/.env.production")
        with self.assertRaisesRegex(ValueError, "configuration"):
            installer.extract_component(self.archive, self.root / "installed")

    def test_special_file_rejected(self):
        self.make_archive("device", tarfile.FIFOTYPE)
        with self.assertRaisesRegex(ValueError, "unsupported"):
            installer.extract_component(self.archive, self.root / "installed")

    def test_absolute_link_rejected(self):
        self.make_archive("alias", tarfile.SYMTYPE, "/outside")
        with self.assertRaisesRegex(ValueError, "absolute"):
            installer.extract_component(self.archive, self.root / "installed")

    def test_escape_link_rejected(self):
        self.make_archive("alias", tarfile.SYMTYPE, "../outside")
        with self.assertRaises((ValueError, tarfile.FilterError)):
            installer.extract_component(self.archive, self.root / "installed")

    def test_existing_destination_refused(self):
        with self.assertRaisesRegex(ValueError, "already exists"):
            installer.stage("a" * 40, self.root, self.root, self.archive, self.root)

    def make_bound_layout(self, sha, missing=()):
        node, ai = self.root / "node", self.root / "ai"
        roots = {"node": node, "ai": ai}
        for kind, root in roots.items():
            root.mkdir()
            for name in installer.binder.COMPONENTS[kind]:
                if name.endswith(".tar.gz"):
                    continue
                value = "fixture"
                if name == "SOURCE_SHA":
                    value = sha
                elif name == "STATUS":
                    value = installer.binder.STATUSES[kind]
                elif name == "TARGET_ABI_SMOKE":
                    value = ("AlmaLinux 9 isolated Node runtime smoke PASS" if kind == "node"
                             else "Native imports PASS\nRelocated preinstalled dependency inventory PASS\nOffline AI health PASS")
                (root / name).write_text(value)
        for kind, name, entrypoint, required in installer.LAYOUT.values():
            with tarfile.open(roots[kind] / name, "w:gz") as archive:
                for path in (entrypoint, required):
                    item = tarfile.TarInfo(path)
                    item.size = 2
                    archive.addfile(item, io.BytesIO(b"ok"))
                # The api component must carry the authenticated maintenance
                # bundle (hosted layout integration contract).
                if name == "api.tar.gz":
                    for path in installer.API_MAINTENANCE:
                        if path in missing:
                            continue
                        item = tarfile.TarInfo(path)
                        item.size = 2
                        archive.addfile(item, io.BytesIO(b"ok"))
                    item = tarfile.TarInfo("package.json")
                    item.size = 2
                    archive.addfile(item, io.BytesIO(b"ok"))
        for kind, root in roots.items():
            (root / "SHA256SUMS").write_text("".join(
                f"{installer.binder.digest(root / name)}  {name}\n"
                for name in sorted(installer.binder.COMPONENTS[kind])))
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps(installer.binder.bind(sha, node, ai)))
        return node, ai, manifest

    def test_bound_install_complete_layout(self):
        sha = "a" * 40
        node, ai, manifest = self.make_bound_layout(sha)
        release = self.root / "release"
        plan = installer.stage(sha, node, ai, manifest, release)
        self.assertEqual(set(plan["services"]), set(installer.LAYOUT))
        self.assertEqual((release / "SOURCE_SHA").read_text().strip(), sha)
        self.assertEqual(plan["status"], "CANDIDATE_ONLY_NOT_DEPLOYABLE")
        for relative in installer.API_MAINTENANCE:
            self.assertTrue((release / "api" / relative).is_file(), relative)

    def test_pinned_predecessor_only_relaxes_new_renderer_in_rehearsal(self):
        sha = "df44dc922f579d441f277c91c878a3c72a79659b"
        renderer = "maintenance/managed-proxy-render.py"
        node, ai, manifest = self.make_bound_layout(sha, (renderer,))
        with self.assertRaisesRegex(ValueError, "maintenance bundle incomplete: " + renderer):
            installer.stage(sha, node, ai, manifest, self.root / "strict")
        plan = installer.stage(sha, node, ai, manifest, self.root / "predecessor",
                               rehearsal_predecessor=True)
        self.assertEqual(plan["status"], "CANDIDATE_ONLY_NOT_DEPLOYABLE")
        self.assertFalse((self.root / "predecessor/api" / renderer).exists())

    def test_rehearsal_cannot_relax_other_revision(self):
        sha = "a" * 40
        node, ai, manifest = self.make_bound_layout(sha, ("maintenance/managed-proxy-render.py",))
        with self.assertRaisesRegex(ValueError, "pinned predecessor"):
            installer.stage(sha, node, ai, manifest, self.root / "unapproved",
                            rehearsal_predecessor=True)

    def test_pinned_predecessor_still_requires_existing_maintenance(self):
        sha = "df44dc922f579d441f277c91c878a3c72a79659b"
        missing = "maintenance/maintenance-verify.cjs"
        node, ai, manifest = self.make_bound_layout(
            sha, ("maintenance/managed-proxy-render.py", missing))
        with self.assertRaisesRegex(ValueError, "maintenance bundle incomplete: " + missing):
            installer.stage(sha, node, ai, manifest, self.root / "incomplete",
                            rehearsal_predecessor=True)

    def test_api_component_without_maintenance_bundle_refused(self):
        sha = "b" * 40
        node, ai = self.root / "node2", self.root / "ai2"
        roots = {"node": node, "ai": ai}
        for kind, root in roots.items():
            root.mkdir()
            for name in installer.binder.COMPONENTS[kind]:
                if name.endswith(".tar.gz"):
                    continue
                value = "fixture"
                if name == "SOURCE_SHA":
                    value = sha
                elif name == "STATUS":
                    value = installer.binder.STATUSES[kind]
                elif name == "TARGET_ABI_SMOKE":
                    value = ("AlmaLinux 9 isolated Node runtime smoke PASS" if kind == "node"
                             else "Native imports PASS\nRelocated preinstalled dependency inventory PASS\nOffline AI health PASS")
                (root / name).write_text(value)
        for kind, name, entrypoint, required in installer.LAYOUT.values():
            with tarfile.open(roots[kind] / name, "w:gz") as archive:
                for path in (entrypoint, required):
                    item = tarfile.TarInfo(path)
                    item.size = 2
                    archive.addfile(item, io.BytesIO(b"ok"))
                if name == "api.tar.gz":
                    # Deliberately omit every maintenance bundle file.
                    item = tarfile.TarInfo("package.json")
                    item.size = 2
                    archive.addfile(item, io.BytesIO(b"ok"))
        for kind, root in roots.items():
            (root / "SHA256SUMS").write_text("".join(
                f"{installer.binder.digest(root / name)}  {name}\n"
                for name in sorted(installer.binder.COMPONENTS[kind])))
        manifest = self.root / "manifest2.json"
        manifest.write_text(json.dumps(installer.binder.bind(sha, node, ai)))
        with self.assertRaisesRegex(ValueError, "maintenance bundle"):
            installer.stage(sha, node, ai, manifest, self.root / "release2")


if __name__ == "__main__":
    unittest.main()
