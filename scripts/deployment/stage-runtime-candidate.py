"""Stage a verified candidate into a disposable hosted release layout.

No production deployment, service restart, secret provisioning or model
selection. A successful extraction proves layout consistency only.
"""
import argparse
import importlib.util
import json
import os
import re
import tarfile
from pathlib import Path, PurePosixPath

spec = importlib.util.spec_from_file_location(
    "runtime_binder", Path(__file__).with_name("bind-runtime-candidates.py"))
binder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(binder)

LAYOUT = {
    "api": ("node", "api.tar.gz", "dist/main.js", "dist/database/data-source.js"),
    "web": ("node", "web.tar.gz", "apps/web/server.js", "apps/web/.next/static"),
    "admin": ("node", "admin.tar.gz", "apps/admin/server.js", "apps/admin/.next/static"),
    "ai": ("ai", "ai-runtime.tar.gz", "app/main.py", "deps"),
}
# The authenticated maintenance bundle must travel inside the packaged api
# component: the operator window runs from api/maintenance, never from a
# source checkout (deployment integration review finding 1).
API_MAINTENANCE = ("maintenance/production-maintenance-orchestrator.cjs",
                   "maintenance/maintenance-verify.cjs",
                   "maintenance/maintenance-runtime-paths.cjs",
                   "maintenance/migration-ledger-contract.cjs",
                   "maintenance/plan-native-demo-order-repair.cjs",
                   "maintenance/plan-historical-settlement-repair.cjs",
                   "maintenance/measure-service-probes.cjs",
                   "maintenance/verify-hosted-maintenance-layout.py",
                   "maintenance/managed-proxy-render.py",
                   "maintenance/MAINTENANCE_RUNTIME.json")
# This exact signed predecessor predates the managed renderer. Its historic
# layout contract is accepted solely by disposable rollback rehearsal.
PINNED_REHEARSAL_PREDECESSOR = "df44dc922f579d441f277c91c878a3c72a79659b"
BLOCKED = {".git", ".env", ".env.local", ".env.production",
           ".env.production.local", ".npmrc", ".venv"}


def extract_component(archive, destination):
    destination.mkdir(mode=0o700)
    with tarfile.open(archive, "r:gz") as source:
        seen = set()
        for member in source.getmembers():
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts:
                raise ValueError("unsafe archive member path")
            if any(part in BLOCKED or part.startswith(".env.") for part in name.parts):
                raise ValueError("configuration or checkout in archive")
            if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                raise ValueError("unsupported archive member type")
            if name in seen:
                raise ValueError("duplicate archive member")
            seen.add(name)
            if member.issym() or member.islnk():
                if PurePosixPath(member.linkname).is_absolute():
                    raise ValueError("absolute archive link")
        # The standard data filter refuses traversal through symlinks,
        # escaping hardlinks, special files and unsafe permission bits.
        source.extractall(destination, filter="data")
    for directory, dirs, files in os.walk(destination, followlinks=False):
        for name in dirs + files:
            item = Path(directory) / name
            if item.is_symlink():
                target = item.resolve(strict=True)
                if not target.is_relative_to(destination.resolve()):
                    raise ValueError("escaping extracted link")
            elif not (item.is_dir() or item.is_file()):
                raise ValueError("unexpected extracted file type")


def stage(sha, node, ai, manifest, release, *, rehearsal_predecessor=False):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("full source revision required")
    if rehearsal_predecessor and sha != PINNED_REHEARSAL_PREDECESSOR:
        raise ValueError("exact pinned predecessor required for rehearsal compatibility")
    release = Path(release)
    if release.exists() or release.is_symlink():
        raise ValueError("release destination already exists")
    actual = binder.bind(sha, node, ai)
    supplied = json.loads(Path(manifest).read_text(encoding="utf-8"))
    if json.dumps(actual, sort_keys=True) != json.dumps(supplied, sort_keys=True):
        raise ValueError("bound manifest mismatch")
    release.mkdir(mode=0o700)
    roots = {"node": Path(node), "ai": Path(ai)}
    for component, (kind, filename, entrypoint, required) in LAYOUT.items():
        target = release / component
        extract_component(roots[kind] / filename, target)
        if not (target / entrypoint).is_file() or not (target / required).exists():
            raise ValueError("incomplete installed component: " + component)
    for relative in API_MAINTENANCE:
        if rehearsal_predecessor and relative == "maintenance/managed-proxy-render.py":
            continue
        if not (release / "api" / relative).is_file():
            raise ValueError("authenticated maintenance bundle incomplete: " + relative)
    # Mark completion only after every component has passed validation.
    (release / "SOURCE_SHA").write_text(sha + "\n")
    (release / "STATUS").write_text("CANDIDATE_ONLY_NOT_DEPLOYABLE\n")
    plan = {
        "sourceSha": sha,
        "status": "CANDIDATE_ONLY_NOT_DEPLOYABLE",
        "services": {
            "api": {"cwd": "api", "argv": ["node", "dist/main.js"]},
            "web": {"cwd": "web/apps/web", "argv": ["node", "server.js"]},
            "admin": {"cwd": "admin/apps/admin", "argv": ["node", "server.js"]},
            "ai": {"cwd": "ai", "argv": ["python3.11", "-S", "-m", "uvicorn", "app.main:app"],
                   "pythonDependencies": "ai/deps",
                   "execPath": "/usr/bin/python3.11"},
        },
        "externalRequirements": ["approved configuration", "approved model assets",
                                 "database and Redis", "reviewed supervisor and rollback",
                                 "monitoring-worker placement"],
    }
    (release / "launch-plan.json").write_text(json.dumps(plan, indent=2) + "\n")
    return plan


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise SystemExit("disposable GitHub-hosted runner required")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--ai", required=True, type=Path)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--release", required=True, type=Path)
    parser.add_argument("--rehearsal-predecessor", action="store_true")
    args = parser.parse_args()
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    parent = args.release.parent.resolve(strict=True)
    if (parent.parent != root or not parent.name.startswith("irexpro-schema.")
            or args.release.name != args.sha):
        raise SystemExit("unexpected candidate staging location")
    if args.rehearsal_predecessor and os.environ.get("PRIOR_SHA") != args.sha:
        raise SystemExit("exact rehearsal predecessor environment required")
    stage(args.sha, args.node, args.ai, args.manifest, args.release,
          rehearsal_predecessor=args.rehearsal_predecessor)
    print("Clean candidate layout PASS (not a production installation)")


if __name__ == "__main__":
    main()
