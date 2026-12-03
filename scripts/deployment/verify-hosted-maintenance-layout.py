"""Read-only check of the actual authenticated hosted maintenance layout.

This is a filesystem contract, not operator approval, runtime authentication,
database migration, service control, broker verification or admission release.
No credentials or configuration contents are read.
"""
import argparse
import json
from pathlib import Path
import re

REQUIRED = (
    "api/package.json", "api/dist/main.js", "api/dist/database/data-source.js",
    "api/dist/modules/broker/adapters/ctrader/ctrader-historical-settlement-repair.js",
    "web/apps/web/server.js", "admin/apps/admin/server.js", "ai/app/main.py",
)
MIGRATIONS = (
    "1796270000000-ConcurrentAccountSessionAuthority.js",
    "1796270001000-ScopeConcurrentSessionGrants.js",
    "1796270002000-CreateHistoricalDemoClosureObservations.js",
    "1796270003000-CreateAccountPerformanceReportingPeriods.js",
    "1796270004000-AddProviderClosedUnattributedOrderDisposition.js",
)

def require(condition, message):
    if not condition:
        raise ValueError(message)

def file(root, relative):
    p = root / relative
    require(p.is_file() and not p.is_symlink() and p.resolve(strict=True) == p,
            "missing or noncanonical required file: " + relative)
    return p

def inspect(root, sha, run):
    root = Path(root)
    require(re.fullmatch(r"[a-f0-9]{40}", sha) is not None, "invalid SHA")
    require(type(run) is int and run > 0, "invalid hosted run")
    require(root.name == sha and root.is_absolute() and root.is_dir()
            and root.resolve(strict=True) == root, "canonical exact revision directory required")
    require(file(root, "SOURCE_SHA").read_text().strip() == sha, "source mismatch")
    require(file(root, "STATUS").read_text().strip() == "CANDIDATE_ONLY_NOT_DEPLOYABLE",
            "unexpected candidate marker")
    receipt = json.loads(file(root, "release-evidence/INSTALLATION.json").read_text())
    require(receipt.get("sourceSha") == sha and receipt.get("runId") == run
            and receipt.get("status") == "AUTHENTICATED_STAGED_NOT_ACTIVATED",
            "installation receipt mismatch")
    for name in REQUIRED:
        file(root, name)
    for name in ("api/node_modules", "ai/deps"):
        p = root / name
        require(p.is_dir() and p.resolve(strict=True) == p, "missing runtime dependencies: " + name)
    for name in MIGRATIONS:
        file(root, "api/dist/database/migrations/" + name)
    return {
        "status": "PACKAGED_LAYOUT_PASS_NOT_DEPLOYMENT_APPROVAL",
        "sourceSha": sha, "runId": run,
        "apiRelativeRoot": "api", "compiledRelativeRoot": "api/dist",
        "requiredMigrationFilesPresent": len(MIGRATIONS),
        "compiledMigrationFiles": len(list((root / "api/dist/database/migrations").glob("*.js"))),
        "databaseMigrationsApplied": False,
        "productionActivationVerified": False,
        "requiresSeparateReviewedOperatorSource": True,
    }

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--release", required=True, type=Path)
    p.add_argument("--sha", required=True)
    p.add_argument("--run-id", required=True, type=int)
    a = p.parse_args()
    try:
        print(json.dumps(inspect(a.release, a.sha, a.run_id), sort_keys=True))
    except (ValueError, OSError, TypeError):
        raise SystemExit("HOLD: hosted maintenance layout could not be established")

if __name__ == "__main__":
    main()
