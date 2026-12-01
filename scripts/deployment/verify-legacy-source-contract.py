#!/usr/bin/env python3
"""Verify the legacy-source rollback contract between the deployed
predecessor and the exact candidate checkout (run from the candidate repo).

Both hosted rehearsal contexts (the workflow's legacy fetch step and
rehearse-packaged-schema.sh) share this single source of truth so the
invariants can never drift between them.

Modes:
  strict            Artifact-transition-era invariant: pnpm-lock.yaml,
                    services/ai-engine and the migration tree must be
                    byte-identical (same git tree hash) between the deployed
                    legacy source and the candidate.
  source-advancing  Source-progressing releases (since #914): the AI-engine
                    source must still be byte-identical, and every deployed
                    migration file must exist unchanged at the same path in
                    the candidate, which may only APPEND new migrations. The
                    dependency lockfile may intentionally diverge for
                    reviewed security overrides.

The mode is deliberately an explicit, reviewed constant pinned in the
hosted-runtime workflow — never a per-run input — so intentional drift is
always a reviewed source change.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

MIGRATIONS_PATH = "apps/api/src/database/migrations"
COMPARED_TREES = ("pnpm-lock.yaml", "services/ai-engine", MIGRATIONS_PATH)
VALID_MODES = ("strict", "source-advancing")


def git(repo: Path | None, *args: str) -> str:
    command = ["git"]
    if repo is not None:
        command += ["-C", str(repo)]
    command += list(args)
    result = subprocess.run(
        command, capture_output=True, text=True, check=False, cwd=str(repo) if repo else None
    )
    if result.returncode != 0:
        raise SystemExit(
            f"verify-legacy-source-contract: git {' '.join(args)} failed: {result.stderr.strip()}"
        )
    return result.stdout


def ls_tree_files(repo: Path, rev: str, path: str) -> dict[str, str]:
    """Map of file path -> blob SHA under `path` at `rev` (no submodules)."""
    out = git(repo, "ls-tree", "-r", f"{rev}:{path}")
    files: dict[str, str] = {}
    for line in out.splitlines():
        if not line:
            continue
        meta, file_path = line.split("\t", 1)
        _mode, object_type, blob = meta.split()
        if object_type != "blob":
            raise SystemExit(
                "verify-legacy-source-contract: non-blob entry in migration tree: " + file_path
            )
        files[file_path] = blob
    return files


def tree_hash(repo: Path, rev: str, path: str) -> str:
    return git(repo, "rev-parse", f"{rev}:{path}").strip()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-root", required=True, help="checkout of the deployed source")
    parser.add_argument(
        "--mode",
        required=True,
        choices=VALID_MODES,
        help="contract mode; must be pinned by the reviewed workflow constant",
    )
    args = parser.parse_args()

    legacy = Path(args.legacy_root).resolve()
    if not legacy.is_dir() or not (legacy / ".git").exists():
        raise SystemExit("verify-legacy-source-contract: legacy root is not a git checkout")

    for path in COMPARED_TREES:
        for repo, label in ((legacy, "legacy"), (None, "candidate")):
            try:
                git(repo, "cat-file", "-e", f"HEAD:{path}")
            except SystemExit:
                raise SystemExit(
                    f"verify-legacy-source-contract: {label} checkout is missing {path}"
                )

    legacy_clean = git(legacy, "status", "--porcelain", "--untracked-files=no")
    if legacy_clean.strip():
        raise SystemExit(
            "verify-legacy-source-contract: legacy checkout has uncommitted changes"
        )

    print(f"legacy_contract_mode={args.mode}")

    # 1. The AI engine source must remain byte-identical in every mode: the
    #    legacy rollback fixture reuses the candidate's hosted AI package.
    if tree_hash(legacy, "HEAD", "services/ai-engine") != tree_hash(None, "HEAD", "services/ai-engine"):
        raise SystemExit(
            "verify-legacy-source-contract: services/ai-engine differs from the deployed source"
        )
    print("legacy_ai_engine_identical=PASS")

    # 2. Migration contract.
    legacy_migrations = ls_tree_files(legacy, "HEAD", MIGRATIONS_PATH)
    if not legacy_migrations:
        raise SystemExit("verify-legacy-source-contract: legacy migration inventory is empty")
    if args.mode == "strict":
        if tree_hash(legacy, "HEAD", MIGRATIONS_PATH) != tree_hash(None, "HEAD", MIGRATIONS_PATH):
            raise SystemExit(
                "verify-legacy-source-contract: strict mode requires an identical migration tree"
            )
        print("legacy_migration_contract=PASS")
    else:
        candidate_migrations = ls_tree_files(None, "HEAD", MIGRATIONS_PATH)
        changed = sorted(
            path
            for path, blob in legacy_migrations.items()
            if candidate_migrations.get(path) != blob
        )
        if changed:
            raise SystemExit(
                "verify-legacy-source-contract: deployed migrations were modified or removed "
                "in the candidate (append-only allowed): " + ", ".join(changed[:5])
            )
        appended = sorted(
            path for path in candidate_migrations if path not in legacy_migrations
        )
        print(
            f"legacy_migration_prefix=PASS legacy_files={len(legacy_migrations)} "
            f"appended_files={len(appended)}"
        )
        for path in appended:
            print(f"legacy_migration_appended={path}")

    # 3. Dependency lockfile contract.
    lockfile_identical = (
        tree_hash(legacy, "HEAD", "pnpm-lock.yaml") == tree_hash(None, "HEAD", "pnpm-lock.yaml")
    )
    if args.mode == "strict" and not lockfile_identical:
        raise SystemExit(
            "verify-legacy-source-contract: strict mode requires an identical pnpm-lock.yaml"
        )
    print(f"legacy_lockfile_identical={'PASS' if lockfile_identical else 'diverged-allowed'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
