"""Read-only check of the actual authenticated hosted maintenance layout.

This is a filesystem contract, not operator approval, runtime authentication,
database migration, service control, broker verification or admission release.
No credentials or configuration contents are read.

The hosted runtime layout is the packaged candidate layout:
  <release>/api/{dist,node_modules,package.json,maintenance}
  <release>/web/apps/web   <release>/admin/apps/admin   <release>/ai
  <release>/release-evidence
It is NOT a repository checkout: there is no apps/api/dist and no
scripts/deployment. The maintenance window runs from the authenticated
api/maintenance bundle (MAINTENANCE_RUNTIME.json digest inventory).
"""
import argparse
import hashlib
import json
from pathlib import Path
import re

REQUIRED = (
    "api/package.json", "api/dist/main.js", "api/dist/database/data-source.js",
    "api/dist/modules/broker/adapters/ctrader/ctrader-historical-settlement-repair.js",
    "web/apps/web/server.js", "admin/apps/admin/server.js", "ai/app/main.py",
)
MIGRATIONS = (
    # 1793495100000-BackfillBrokerCloseBarrierReasons is the compatibility
    # placeholder for the applied production ledger record whose original
    # source was never committed; its presence makes the production ledger an
    # exact prefix of the compiled inventory (see the migration file docs).
    "1793495100000-BackfillBrokerCloseBarrierReasons.js",
    "1796270000000-ConcurrentAccountSessionAuthority.js",
    "1796270001000-ScopeConcurrentSessionGrants.js",
    "1796270002000-CreateHistoricalDemoClosureObservations.js",
    "1796270003000-CreateAccountPerformanceReportingPeriods.js",
    "1796270004000-AddProviderClosedUnattributedOrderDisposition.js",
    "1796270005000-RestoreOrderStatusConstraint.js",
    "1796270006000-AddCountedBrokerPositionIdentities.js",
)
MAINTENANCE_REQUIRED = (
    "production-maintenance-orchestrator.cjs",
    "maintenance-verify.cjs",
    "maintenance-drain-audit.cjs",
    "maintenance-runtime-paths.cjs",
    "migration-ledger-contract.cjs",
    "native-demo-repair-transaction.cjs",
    "historical-demo-closure-observations.cjs",
    "plan-native-demo-order-repair.cjs",
    "plan-historical-settlement-repair.cjs",
    "measure-service-probes.cjs",
    "verify-hosted-maintenance-layout.py",
    "managed-proxy-render.py",
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def file(root, relative):
    p = root / relative
    require(p.is_file() and not p.is_symlink() and p.resolve(strict=True) == p,
            "missing or noncanonical required file: " + relative)
    return p


def verify_maintenance_bundle(root):
    """The authenticated maintenance bundle must match its digest inventory."""
    manifest_file = file(root, "api/maintenance/MAINTENANCE_RUNTIME.json")
    manifest = json.loads(manifest_file.read_text())
    require(manifest.get("status") == "MAINTENANCE_CODE_ONLY_NOT_ENABLED",
            "unexpected maintenance bundle status")
    require(isinstance(manifest.get("files"), list) and manifest["files"],
            "maintenance inventory empty")
    listed = sorted(entry["name"] for entry in manifest["files"])
    require(listed == sorted(set(listed)), "duplicate maintenance inventory entry")
    for name in MAINTENANCE_REQUIRED:
        require(name in listed, "required maintenance script absent: " + name)
    present = sorted(
        p.name for p in (root / "api/maintenance").iterdir()
        if p.name.endswith((".cjs", ".py"))
    )
    require(present == listed, "maintenance bundle file set mismatch")
    for entry in manifest["files"]:
        digest = hashlib.sha256(file(root, "api/maintenance/" + entry["name"]).read_bytes()).hexdigest()
        require(digest == entry.get("sha256"),
                "maintenance script digest mismatch: " + entry["name"])
    return len(listed)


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
    require(file(root, "launch-plan.json").is_file(), "launch plan absent")
    # The hosted layout must NOT be a repository checkout.
    require(not (root / "apps").exists() and not (root / "scripts").exists(),
            "hosted layout must not contain a repository checkout")
    for name in REQUIRED:
        file(root, name)
    for name in ("api/node_modules", "ai/deps"):
        p = root / name
        require(p.is_dir() and p.resolve(strict=True) == p, "missing runtime dependencies: " + name)
    for name in MIGRATIONS:
        file(root, "api/dist/database/migrations/" + name)
    maintenance_entries = verify_maintenance_bundle(root)
    return {
        "status": "PACKAGED_LAYOUT_PASS_NOT_DEPLOYMENT_APPROVAL",
        "sourceSha": sha, "runId": run,
        "apiRelativeRoot": "api", "compiledRelativeRoot": "api/dist",
        "maintenanceBundleEntries": maintenance_entries,
        "requiredMigrationFilesPresent": len(MIGRATIONS),
        "compiledMigrationFiles": len(list((root / "api/dist/database/migrations").glob("*.js"))),
        "databaseMigrationsApplied": False,
        "productionActivationVerified": False,
        "requiresSeparateReviewedOperatorSource": False,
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
