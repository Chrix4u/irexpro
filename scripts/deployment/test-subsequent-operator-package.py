#!/usr/bin/env python3
"""Pure rendering and input-policy tests; never dispatch or approve a workflow."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = yaml.safe_load((ROOT / ".github/workflows/production-maintenance.yml").read_text())
AUTH = WORKFLOW["jobs"]["authorize"]
PACKAGE = WORKFLOW["jobs"]["operator-execution-package"]
TEMPLATE = "subsequent-release-maintenance-phase-commands.template"
INITIAL = "production-maintenance-phase-commands.template"


def step(job, name):
    return next(s for s in job["steps"] if s["name"] == name)


def env(**overrides):
    return {**os.environ, "APPROVED_SHA": "a"*40, "HOSTED_RUN_ID": "123",
            "OPERATOR_LABEL": "Fixture operator", "MAX_BACKUP_AGE": "240",
            "MAINTENANCE_KIND": "subsequent-release", "EXPECTED_DISPOSITIONS": "2",
            "EXPECTED_EXCEPTIONS": "1", "EXPECTED_SETTLEMENTS": "1",
            "EXPECTED_PENDING": '["Fixture1796270005000"]', **overrides}


def run(script, cwd, **overrides):
    return subprocess.run(["bash", "-c", script], cwd=cwd, env=env(**overrides),
                          capture_output=True, text=True, check=False)


class SubsequentPackageTests(unittest.TestCase):
    def test_same_protected_gate(self):
        self.assertEqual(AUTH["environment"]["name"], "production-maintenance")
        self.assertIn("APPROVE PRODUCTION MAINTENANCE", AUTH["if"])
        self.assertEqual(PACKAGE["needs"], ["authorize"])
        proof = step(AUTH, "Verify subsequent-window rehearsal and release security on exact main")
        self.assertIn("subsequent-release", proof["if"])
        self.assertIn("Full rehearsal on disposable PostgreSQL", proof["run"])
        self.assertIn("Subsequent release - full second window with actual backup restoration", proof["run"])
        self.assertIn('event=push', proof["run"])
        self.assertIn("release-security.yml", proof["run"])

    def test_input_gate(self):
        script = step(AUTH, "Validate dispatch inputs (never interpolated into the shell)")["run"]
        with tempfile.TemporaryDirectory() as temp:
            self.assertEqual(run(script, temp).returncode, 0)
            self.assertEqual(run(script, temp, EXPECTED_PENDING="[]", EXPECTED_EXCEPTIONS="0").returncode, 0)
            for invalid in [
                {"MAINTENANCE_KIND": "unknown"}, {"MAX_BACKUP_AGE": "241"},
                {"EXPECTED_DISPOSITIONS": "0"}, {"EXPECTED_EXCEPTIONS": "-1"},
                {"EXPECTED_SETTLEMENTS": ""}, {"EXPECTED_PENDING": ""},
                {"EXPECTED_PENDING": "{}"}, {"EXPECTED_PENDING": "[] []"},
                {"EXPECTED_PENDING": '["bad/name1796270005000"]'},
                {"EXPECTED_PENDING": '["A1796270005000","A1796270005000"]'},
                {"MAINTENANCE_KIND": "initial-reconciliation"},
            ]:
                with self.subTest(invalid=invalid):
                    self.assertEqual(run(script, temp, **invalid).returncode, 12)
            self.assertEqual(run(script, temp, MAINTENANCE_KIND="initial-reconciliation",
                                 EXPECTED_DISPOSITIONS="", EXPECTED_EXCEPTIONS="",
                                 EXPECTED_SETTLEMENTS="", EXPECTED_PENDING="").returncode, 0)

    def test_package_render_and_context(self):
        script = step(PACKAGE, "Render the exact phase commands")["run"]
        with tempfile.TemporaryDirectory() as temp:
            t = Path(temp)
            (t / "docs/runbooks").mkdir(parents=True)
            for name in [INITIAL, TEMPLATE]:
                shutil.copyfile(ROOT / "docs/runbooks" / name, t / "docs/runbooks" / name)
            result = run(script, temp)
            self.assertEqual(result.returncode, 0, result.stderr)
            rendered = (t / "evidence/authorized-operator-commands.txt").read_text()
            self.assertNotRegex(rendered, r"@[A-Z_]+@")
            phases = re.findall(r"^ORCH --phase ([a-z-]+)$", rendered, flags=re.M)
            self.assertEqual(phases, ["preverify", "backup", "drain",
                "rollback-verify", "migrate-apply", "baseline-verify", "accounting-verify",
                "deliver-runtime", "health-verify", "fence-release"])
            self.assertIn('--subsequent-release "${PRESERVE_ARGS[@]}" "$@"', rendered)
            self.assertRegex(rendered, r'(?s)if \[ "\$PRESERVE_SESSIONS" = true \]; then\n  ORCH --phase fence-acquire\n  ORCH --phase exposure-drain\nfi')
            self.assertIn('if [ "$PRESERVE_SESSIONS" != true ]; then\n  ORCH --phase fence-acquire\nfi', rendered)
            self.assertNotIn("plan-native-demo-order-repair.cjs", rendered)
            self.assertNotIn("plan-historical-settlement-repair.cjs", rendered)
            self.assertIn("independent", rendered)
            self.assertIn("RESTORE_VERIFICATION_MATCHES_FRESH_BACKUP", rendered)
            match = re.search(r'python3 - "\$MAINT/context.json" <<\'PY\'\n(.*?)\nPY\n', rendered, flags=re.S)
            self.assertIsNotNone(match)
            # Execute only the context-rendering Python block in a temporary
            # fixture directory. Never run the actual operator instructions.
            context = t / "context.json"
            result = subprocess.run(["python3", "-", str(context)], input=match.group(1),
                env=env(MAINT=temp, BACKUPS=str(t/"backup"), DB_NAME="fixture",
                        RELEASES=str(t/"releases"), CERTIFIED=str(t/"release"),
                        PREDECESSOR_SHA="b"*40, PREDECESSOR_KIND="packaged-release",
                        PREDECESSOR_ROOT="", EXISTING_FENCE_TOKEN_FILE=""),
                capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            ctx = json.loads(context.read_text())
            self.assertTrue(ctx["subsequentRelease"])
            self.assertFalse(ctx["preserveSessions"])
            self.assertEqual(ctx["approvedSha"], "a"*40)
            self.assertEqual(ctx["adjudication"], {"expectedCandidates": 2,
                "expectedExceptions": 1, "expectedSettlements": 1})
            self.assertEqual(ctx["migration"]["expectedPending"], ["Fixture1796270005000"])
            self.assertNotIn("existingFenceTokenFile", ctx)
            self.assertNotIn("predecessorRoot", ctx["runtime"])
            self.assertEqual(context.stat().st_mode & 0o777, 0o600)
            # Original initial template remains available and unchanged.
            result = run(script, temp, MAINTENANCE_KIND="initial-reconciliation",
                         EXPECTED_DISPOSITIONS="", EXPECTED_EXCEPTIONS="",
                         EXPECTED_SETTLEMENTS="", EXPECTED_PENDING="")
            self.assertEqual(result.returncode, 0, result.stderr)
            initial = (t / "evidence/authorized-operator-commands.txt").read_text()
            self.assertIn("ORCH --phase adjudicate-preview", initial)
            self.assertIn("ORCH --phase adjudicate-apply", initial)
            self.assertNotIn(' --subsequent-release "$@"', initial)


if __name__ == "__main__":
    unittest.main()
