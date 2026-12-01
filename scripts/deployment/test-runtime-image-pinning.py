"""Prevent mutable container tags from returning to runtime release scripts."""
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parent
ALMA = "docker.io/library/almalinux@sha256:02df05719ef287ebd0df0a1eedb9172a00bd70703aed7b25660e426b8e0d6047"
REDIS = "docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"
POSTGRES = "postgres:16-bookworm@sha256:92620daddcd947f8d5ab5ba66e848702fe443d87fed30c4cea8e389fd78dfc55"


class RuntimeImagePinning(unittest.TestCase):
    def test_exact_reviewed_base_references(self):
        for filename, expected in {
            "package-ai-runtime-candidate.sh": [ALMA],
            "verify-node-runtime-almalinux.sh": [ALMA],
            "rehearse-packaged-schema.sh": [ALMA, REDIS, POSTGRES],
        }.items():
            with self.subTest(filename=filename):
                script = ROOT / filename
                source = script.read_text()
                for image in expected:
                    self.assertIn("'" + image + "'", source)
                self.assertNotRegex(source, r"almalinux:9|redis:7-alpine")
                self.assertNotRegex(source, r"docker pull\s+[^\n]*:latest")
                subprocess.run(["bash", "-n", str(script)], check=True)

    def test_pull_and_inspect_use_pinned_variables(self):
        node = (ROOT / "verify-node-runtime-almalinux.sh").read_text()
        ai = (ROOT / "package-ai-runtime-candidate.sh").read_text()
        rehearsal = (ROOT / "rehearse-packaged-schema.sh").read_text()
        self.assertIn('docker pull "$image"', node)
        self.assertIn('docker pull "$base"', ai)
        for variable in ("pg_image", "base_digest", "redis_digest"):
            self.assertIn('docker pull "$' + variable + '"', rehearsal)
        self.assertNotIn("{{index .RepoDigests 0}}", rehearsal)


if __name__ == "__main__":
    unittest.main()
