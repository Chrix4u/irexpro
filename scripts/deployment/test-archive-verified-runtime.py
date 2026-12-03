import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("archive", Path(__file__).with_name("archive-verified-runtime.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

SHA = "a" * 40
def run(workflow):
    return {"id": 10, "head_sha": SHA, "head_branch": "main", "event": "push",
            "status": "completed", "conclusion": "success", "path": workflow,
            "repository": {"full_name": m.REPO}, "head_repository": {"full_name": m.REPO}}

class ArchiveTests(unittest.TestCase):
    def test_exact_main_push_run(self):
        m.validate_run(run(m.HOSTED), SHA, 10, m.HOSTED)
        m.validate_run(run(m.GATE), SHA, 10, m.GATE)

    def test_reject_pr_fork_wrong_workflow_and_failure(self):
        for key, value in (("event", "pull_request"), ("head_branch", "other"),
                           ("head_sha", "b"*40), ("conclusion", "failure"),
                           ("path", m.GATE), ("id", 11),
                           ("head_repository", {"full_name": "fork/irexpro"})):
            invalid = run(m.HOSTED)
            invalid[key] = value
            with self.assertRaises(ValueError):
                m.validate_run(invalid, SHA, 10, m.HOSTED)

    def test_historical_revision_requires_ancestry(self):
        m.verify_main_ancestor({"status": "ahead", "merge_base_commit": {"sha": SHA}}, SHA)
        with self.assertRaises(ValueError):
            m.verify_main_ancestor({"status": "diverged", "merge_base_commit": {"sha": SHA}}, SHA)

    def test_metadata_exact_components_and_identity(self):
        rows = {k: {"id": i+1, "size_in_bytes": 100, "digest": "sha256:" + "b"*64}
                for i, k in enumerate(m.KINDS)}
        rec = m.record(SHA, 10, 20, rows)
        m.validate_record(rec, SHA)
        self.assertEqual(rec["status"], m.STATUS)
        rec["artifacts"]["node"]["id"] = rec["artifacts"]["ai"]["id"]
        with self.assertRaises(ValueError):
            m.validate_record(rec, SHA)

if __name__ == "__main__":
    unittest.main()
