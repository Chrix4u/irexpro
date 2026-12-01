"""Regression tests for the legacy-source rollback contract checker.

Builds synthetic candidate/legacy git repos and asserts every contract
direction: strict identity, source-advancing append-only migrations, and
the failure modes (modified or removed deployed migration, AI-engine drift,
lockfile drift under strict mode).
"""
from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("verify-legacy-source-contract.py")
MIGRATIONS = "apps/api/src/database/migrations"


def run_git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
        env={
            "PATH": "/usr/bin:/bin:/usr/local/bin",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@t",
            "HOME": str(repo),
        },
    )


def write(repo: Path, relative: str, content: str) -> None:
    path = repo / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)


class LegacyContractTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.candidate = self.root / "candidate"
        self.legacy = self.root / "legacy"
        for repo in (self.candidate, self.legacy):
            repo.mkdir()
            run_git(repo, "init", "--initial-branch=main")
        for repo in (self.candidate, self.legacy):
            write(repo, "pnpm-lock.yaml", "lockfile-v1\n")
            write(repo, "services/ai-engine/model.py", "MODEL = 'v8.5'\n")
            write(repo, f"{MIGRATIONS}/1000000000000-Base.ts", "export class Base {}\n")
            write(repo, f"{MIGRATIONS}/1000000000001-Second.ts", "export class Second {}\n")
            run_git(repo, "add", "-A")
            run_git(repo, "commit", "-m", "init")
        self.maxDiff = None

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def check(self, mode: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--legacy-root", str(self.legacy), "--mode", mode],
            capture_output=True,
            text=True,
            cwd=str(self.candidate),
        )

    def commit_candidate(self) -> None:
        run_git(self.candidate, "add", "-A")
        run_git(self.candidate, "commit", "-m", "candidate change")

    # ── strict mode ────────────────────────────────────────────────────────

    def test_strict_passes_on_identical_contracts(self) -> None:
        result = self.check("strict")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("legacy_lockfile_identical=PASS", result.stdout)
        self.assertIn("legacy_migration_contract=PASS", result.stdout)
        self.assertIn("legacy_ai_engine_identical=PASS", result.stdout)

    def test_strict_fails_on_lockfile_drift(self) -> None:
        write(self.candidate, "pnpm-lock.yaml", "lockfile-v2\n")
        self.commit_candidate()
        result = self.check("strict")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("identical pnpm-lock.yaml", result.stderr)

    def test_strict_fails_on_appended_migration(self) -> None:
        write(self.candidate, f"{MIGRATIONS}/1000000000002-Third.ts", "export class Third {}\n")
        self.commit_candidate()
        result = self.check("strict")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("identical migration tree", result.stderr)

    # ── source-advancing mode ──────────────────────────────────────────────

    def test_source_advancing_allows_appended_migration_and_lockfile_drift(self) -> None:
        write(self.candidate, "pnpm-lock.yaml", "lockfile-v2-security-overrides\n")
        write(self.candidate, f"{MIGRATIONS}/1000000000002-Third.ts", "export class Third {}\n")
        self.commit_candidate()
        result = self.check("source-advancing")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("legacy_migration_prefix=PASS", result.stdout)
        self.assertIn("legacy_files=2", result.stdout)
        self.assertIn("appended_files=1", result.stdout)
        self.assertIn("legacy_migration_appended=1000000000002-Third.ts", result.stdout)
        self.assertIn("legacy_lockfile_identical=diverged-allowed", result.stdout)

    def test_source_advancing_fails_on_modified_deployed_migration(self) -> None:
        write(self.candidate, f"{MIGRATIONS}/1000000000000-Base.ts", "export class Base2 {}\n")
        self.commit_candidate()
        result = self.check("source-advancing")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("modified or removed", result.stderr)
        self.assertIn("1000000000000-Base.ts", result.stderr)

    def test_source_advancing_fails_on_removed_deployed_migration(self) -> None:
        (self.candidate / MIGRATIONS / "1000000000001-Second.ts").unlink()
        self.commit_candidate()
        result = self.check("source-advancing")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("modified or removed", result.stderr)

    def test_source_advancing_fails_on_ai_engine_drift(self) -> None:
        write(self.candidate, "services/ai-engine/model.py", "MODEL = 'v9'\n")
        self.commit_candidate()
        result = self.check("source-advancing")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("services/ai-engine differs", result.stderr)

    def test_source_advancing_fails_on_dirty_legacy_checkout(self) -> None:
        write(self.legacy, "pnpm-lock.yaml", "dirty\n")
        result = self.check("source-advancing")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("uncommitted changes", result.stderr)

    def test_missing_candidate_path_fails_closed(self) -> None:
        subprocess.run(["rm", "-rf", str(self.candidate / "services/ai-engine")], check=True)
        self.commit_candidate()
        for mode in ("strict", "source-advancing"):
            result = self.check(mode)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("missing services/ai-engine", result.stderr)

    def test_mode_must_be_explicit(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--legacy-root", str(self.legacy)],
            capture_output=True,
            text=True,
            cwd=str(self.candidate),
        )
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
