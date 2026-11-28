"""Validate and consume the candidate-only launch plan; never deploy."""
import argparse
import json
import re
from pathlib import Path

SERVICES = {
    "api": {"cwd": "api", "argv": ["node", "dist/main.js"]},
    "web": {"cwd": "web/apps/web", "argv": ["node", "server.js"]},
    "admin": {"cwd": "admin/apps/admin", "argv": ["node", "server.js"]},
    "ai": {"cwd": "ai", "argv": ["python3.11", "-S", "-m", "uvicorn", "app.main:app"],
           "pythonDependencies": "ai/deps"},
}
STATUS = "CANDIDATE_ONLY_NOT_DEPLOYABLE"


def load(release, sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("invalid source revision")
    root = Path(release)
    if root.is_symlink() or not root.is_dir():
        raise ValueError("invalid release root")
    root = root.resolve(strict=True)
    for filename, expected in (("SOURCE_SHA", sha), ("STATUS", STATUS)):
        path = root / filename
        if path.is_symlink() or not path.is_file() or path.read_text().strip() != expected:
            raise ValueError("invalid release marker: " + filename)
    path = root / "launch-plan.json"
    if path.is_symlink() or not path.is_file():
        raise ValueError("missing regular launch plan")
    def unique(pairs):
        record = {}
        for key, value in pairs:
            if key in record:
                raise ValueError("duplicate launch-plan key")
            record[key] = value
        return record
    plan = json.loads(path.read_text(), object_pairs_hook=unique)
    if (plan.get("sourceSha") != sha or plan.get("status") != STATUS
            or plan.get("services") != SERVICES):
        raise ValueError("unexpected launch contract")
    for service, entry in SERVICES.items():
        cwd = root / entry["cwd"]
        if not cwd.is_dir() or cwd.resolve() != cwd:
            raise ValueError("invalid service working directory: " + service)
        target = cwd / ("app/main.py" if service == "ai" else entry["argv"][1])
        if not target.is_file() or not target.resolve().is_relative_to(cwd):
            raise ValueError("invalid service entrypoint: " + service)
    deps = root / SERVICES["ai"]["pythonDependencies"]
    if not deps.is_dir() or deps.resolve() != deps:
        raise ValueError("invalid Python dependency directory")
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--service", choices=SERVICES, required=True)
    args = parser.parse_args()
    plan = load(args.release, args.sha)
    # Exact allowlisted tokens, one per line, never shell-evaluated.
    for token in plan["services"][args.service]["argv"]:
        print(token)


if __name__ == "__main__":
    main()
