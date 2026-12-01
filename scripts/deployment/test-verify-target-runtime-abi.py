import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "abi", Path(__file__).with_name("verify-target-runtime-abi.py"))
abi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(abi)


class TargetAbiTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "node").mkdir()
        (self.root / "ai").mkdir()
        (self.root / "node/BUILD_ABI").write_text("x86_64\nglibc 2.39\nv22.23.5\n10.15.1\n")
        (self.root / "node/TARGET_ABI_SMOKE").write_text("glibc 2.34\nv22.23.5\nAlmaLinux 9 isolated Node runtime smoke PASS\n")
        (self.root / "ai/TARGET_ABI_SMOKE").write_text("Python 3.11.13\nNative imports PASS\nOffline AI health PASS\n")
        self.expected = {"os": "almalinux", "osMajor": "9", "machine": "x86_64",
                         "glibc": "glibc 2.34", "node": "v22.23.5", "python": "Python 3.11.13",
                         "libgomp": True}

    def test_matching_actual_host(self):
        with patch.object(abi, "read_host", return_value=self.expected):
            self.assertEqual(abi.verify(self.root)["status"],
                             "TARGET_ABI_PREFLIGHT_PASS_NOT_RUNTIME_CERTIFICATION")

    def test_each_mismatch_refused(self):
        for key in self.expected:
            with self.subTest(key=key), patch.object(abi, "read_host", return_value={**self.expected, key: None}):
                with self.assertRaisesRegex(ValueError, "target ABI mismatch"):
                    abi.verify(self.root)

    def test_missing_or_ambiguous_smoke_evidence(self):
        p = self.root / "node/TARGET_ABI_SMOKE"
        p.write_text("glibc 2.34\nv22.23.5\nv22.23.6\n")
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            abi.expected_abi(self.root)

    def test_build_and_target_interpreter_disagreement(self):
        (self.root / "node/BUILD_ABI").write_text("x86_64\nv22.23.6\n")
        with self.assertRaisesRegex(ValueError, "versions differ"):
            abi.expected_abi(self.root)

    def test_missing_ai_native_evidence(self):
        (self.root / "ai/TARGET_ABI_SMOKE").write_text("Python 3.11.13\n")
        with self.assertRaisesRegex(ValueError, "incomplete"):
            abi.expected_abi(self.root)


if __name__ == "__main__":
    unittest.main()
