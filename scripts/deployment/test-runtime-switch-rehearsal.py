import fcntl
import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "switch", Path(__file__).with_name("runtime-switch-rehearsal.py"))
switch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(switch)


class RuntimeSwitchTests(unittest.TestCase):
    previous = "a" * 40
    candidate = "b" * 40

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="irexpro-synthetic-switch-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / "SYNTHETIC_REHEARSAL_ONLY").write_text("synthetic fixture\n")
        for sha in (self.previous, self.candidate):
            release = self.root / "releases" / sha
            release.mkdir(parents=True)
            (release / "SOURCE_SHA").write_text(sha + "\n")
        (self.root / "current").symlink_to(Path("releases") / self.previous)

    def run_switch(self, health=lambda p: True, compatible=lambda a, b: True, expected=None):
        return switch.rehearse(self.root, expected or self.previous,
                               self.candidate, compatible, health)

    def current(self):
        return (self.root / "current").resolve().name

    def test_successful_switch(self):
        self.assertEqual(self.run_switch(), "SYNTHETIC_SWITCH_VERIFIED")
        self.assertEqual(self.current(), self.candidate)

    def test_failed_candidate_restores_verified_previous(self):
        self.assertEqual(self.run_switch(health=lambda p: p.name == self.previous),
                         "SYNTHETIC_ROLLBACK_VERIFIED")
        self.assertEqual(self.current(), self.previous)

    def test_health_exception_restores_previous(self):
        def health(path):
            if path.name == self.candidate:
                raise RuntimeError("synthetic health error")
            return True
        self.assertEqual(self.run_switch(health=health), "SYNTHETIC_ROLLBACK_VERIFIED")
        self.assertEqual(self.current(), self.previous)

    def test_stale_expected_revision_refused(self):
        with self.assertRaisesRegex(switch.SwitchRefused, "revision changed"):
            self.run_switch(expected="c" * 40)
        self.assertEqual(self.current(), self.previous)

    def test_forward_incompatibility_refused(self):
        with self.assertRaisesRegex(switch.SwitchRefused, "forward compatibility"):
            self.run_switch(compatible=lambda a, b: False)
        self.assertEqual(self.current(), self.previous)

    def test_rollback_incompatibility_refused_before_switch(self):
        with self.assertRaisesRegex(switch.SwitchRefused, "rollback compatibility"):
            self.run_switch(compatible=lambda a, b: a.name == self.previous)
        self.assertEqual(self.current(), self.previous)

    def test_changed_compatibility_refuses_automatic_rollback(self):
        state = {"failed": False}
        def health(path):
            if path.name == self.candidate:
                state["failed"] = True
                return False
            return True
        with self.assertRaisesRegex(switch.SwitchRefused, "manual recovery"):
            self.run_switch(health=health, compatible=lambda a, b: not state["failed"])
        self.assertEqual(self.current(), self.candidate)

    def test_previous_health_failure_refused_before_switch(self):
        with self.assertRaisesRegex(switch.SwitchRefused, "previous runtime health"):
            self.run_switch(health=lambda p: False)
        self.assertEqual(self.current(), self.previous)

    def test_rollback_health_failure_is_not_success(self):
        calls = []
        def health(path):
            calls.append(path.name)
            return len(calls) == 1
        with self.assertRaisesRegex(switch.SwitchRefused, "rollback health unverified"):
            self.run_switch(health=health)
        self.assertEqual(self.current(), self.previous)

    def test_lock_contention_refused(self):
        with (self.root / ".switch.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(switch.SwitchRefused, "already in progress"):
                self.run_switch()
        self.assertEqual(self.current(), self.previous)

    def test_marker_mismatch_refused(self):
        (self.root / "releases" / self.candidate / "SOURCE_SHA").write_text(self.previous)
        with self.assertRaisesRegex(switch.SwitchRefused, "marker mismatch"):
            self.run_switch()
        self.assertEqual(self.current(), self.previous)

    def test_interrupted_pointer_refused(self):
        (self.root / ".candidate-pointer").symlink_to(Path("releases") / self.candidate)
        with self.assertRaisesRegex(switch.SwitchRefused, "interrupted switch"):
            self.run_switch()
        self.assertEqual(self.current(), self.previous)

    def test_missing_fixture_marker_refused(self):
        (self.root / "SYNTHETIC_REHEARSAL_ONLY").unlink()
        with self.assertRaisesRegex(switch.SwitchRefused, "fixture root"):
            self.run_switch()


if __name__ == "__main__":
    unittest.main()
