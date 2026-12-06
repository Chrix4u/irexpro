import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "contract", Path(__file__).with_name("candidate-service-contract.py"))
contract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(contract)


class ServiceContractTests(unittest.TestCase):
    sha = "a" * 40

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "SOURCE_SHA").write_text(self.sha + "\n")
        (self.root / "STATUS").write_text(contract.STATUS + "\n")
        self.plan = {"sourceSha": self.sha, "status": contract.STATUS,
                     "services": json.loads(json.dumps(contract.SERVICES))}
        for entry in ("api/dist/main.js", "web/apps/web/server.js",
                      "admin/apps/admin/server.js", "ai/app/main.py"):
            path = self.root / entry
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        (self.root / "ai/deps").mkdir()
        self.save()

    def save(self):
        (self.root / "launch-plan.json").write_text(json.dumps(self.plan))

    def test_exact_four_service_contract(self):
        self.assertEqual(contract.load(self.root, self.sha), self.plan)

    def test_refuses_command_substitution(self):
        self.plan["services"]["api"]["argv"] = ["sh", "-c", "echo fixture"]
        self.save()
        with self.assertRaisesRegex(ValueError, "unexpected launch contract"):
            contract.load(self.root, self.sha)

    def test_refuses_additional_worker(self):
        self.plan["services"]["worker"] = {"cwd": "api", "argv": ["node", "worker.js"]}
        self.save()
        with self.assertRaisesRegex(ValueError, "unexpected launch contract"):
            contract.load(self.root, self.sha)

    def test_pinned_interpreter_is_exact_system_path(self):
        # Positive binding: the contract pins the supervised system
        # interpreter for ai, and a valid plan must carry exactly that pin.
        self.assertEqual(contract.SERVICES["ai"]["execPath"], "/usr/bin/python3.11")
        self.assertEqual(
            contract.load(self.root, self.sha)["services"]["ai"]["execPath"],
            "/usr/bin/python3.11",
        )

    def test_refuses_missing_pinned_interpreter(self):
        del self.plan["services"]["ai"]["execPath"]
        self.save()
        with self.assertRaisesRegex(ValueError, "unexpected launch contract"):
            contract.load(self.root, self.sha)

    def test_refuses_foreign_pinned_interpreter(self):
        self.plan["services"]["ai"]["execPath"] = "/usr/local/bin/python3.11"
        self.save()
        with self.assertRaisesRegex(ValueError, "unexpected launch contract"):
            contract.load(self.root, self.sha)

    def test_refuses_release_relative_pinned_interpreter(self):
        self.plan["services"]["ai"]["execPath"] = "ai/deps/bin/python3.11"
        self.save()
        with self.assertRaisesRegex(ValueError, "unexpected launch contract"):
            contract.load(self.root, self.sha)

    def test_refuses_relative_pinned_interpreter_in_contract(self):
        # Fail-closed even against corruption of the contract constant itself.
        saved = dict(contract.SERVICES["ai"])
        contract.SERVICES["ai"]["execPath"] = "python3.11"
        try:
            with self.assertRaisesRegex(
                ValueError, "invalid pinned interpreter path"
            ):
                contract.load(self.root, self.sha)
        finally:
            contract.SERVICES["ai"].clear()
            contract.SERVICES["ai"].update(saved)

    def test_refuses_missing_entrypoint(self):
        (self.root / "web/apps/web/server.js").unlink()
        with self.assertRaisesRegex(ValueError, "invalid service entrypoint"):
            contract.load(self.root, self.sha)

    def test_refuses_unapproved_status(self):
        (self.root / "STATUS").write_text("RELEASE_APPROVED")
        with self.assertRaisesRegex(ValueError, "invalid release marker"):
            contract.load(self.root, self.sha)

    def test_refuses_wrong_revision(self):
        with self.assertRaisesRegex(ValueError, "invalid release marker"):
            contract.load(self.root, "b" * 40)

    def test_refuses_duplicate_plan_key(self):
        path = self.root / "launch-plan.json"
        path.write_text(path.read_text().replace('"sourceSha":', '"sourceSha": "bad", "sourceSha":'))
        with self.assertRaisesRegex(ValueError, "duplicate launch-plan key"):
            contract.load(self.root, self.sha)


if __name__ == "__main__":
    unittest.main()
