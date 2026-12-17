"""Bind independently checked Node and Python artifacts; no production deployment."""
import argparse
import hashlib
import json
import re
from pathlib import Path


COMPONENTS = {
    "node": {"api.tar.gz", "web.tar.gz", "admin.tar.gz", "SOURCE_SHA",
             "STATUS", "BUILD_ABI", "TARGET_ABI_SMOKE"},
    "ai": {"ai-runtime.tar.gz", "SOURCE_SHA", "STATUS", "TARGET_ABI_SMOKE"},
}
STATUSES = {
    "node": "node-runtime-candidate-not-certified",
    "ai": "preinstalled-ai-runtime-candidate-no-models-no-production-certification",
}


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_component(root, kind, sha):
    root = Path(root)
    if not root.is_dir() or root.is_symlink():
        raise ValueError(f"{kind}: invalid artifact directory")
    allowed = COMPONENTS[kind]
    if {p.name for p in root.iterdir()} != allowed | {"SHA256SUMS"}:
        raise ValueError(f"{kind}: unexpected or missing files")
    for p in root.iterdir():
        if not p.is_file() or p.is_symlink():
            raise ValueError(f"{kind}: expected regular file")
    expected = {}
    for line in (root / "SHA256SUMS").read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([A-Za-z0-9_.-]+)", line)
        if not match:
            raise ValueError(f"{kind}: invalid manifest line")
        checksum, name = match.groups()
        if name not in allowed or name in expected:
            raise ValueError(f"{kind}: invalid manifest member")
        expected[name] = checksum
    if set(expected) != allowed:
        raise ValueError(f"{kind}: incomplete manifest")
    if (root / "SOURCE_SHA").read_text().strip() != sha:
        raise ValueError(f"{kind}: source revision mismatch")
    if (root / "STATUS").read_text().strip() != STATUSES[kind]:
        raise ValueError(f"{kind}: unexpected status")
    for name, checksum in expected.items():
        if digest(root / name) != checksum:
            raise ValueError(f"{kind}: checksum mismatch: {name}")
    smoke = (root / "TARGET_ABI_SMOKE").read_text()
    if kind == "node" and "AlmaLinux 9 isolated Node runtime smoke PASS" not in smoke:
        raise ValueError("node: missing target smoke evidence")
    if kind == "ai" and not all(x in smoke for x in ("Native imports PASS", "Relocated preinstalled dependency inventory PASS", "Offline AI health PASS")):
        raise ValueError("ai: missing target smoke evidence")
    return {name: {"sha256": expected[name], "bytes": (root / name).stat().st_size}
            for name in sorted(expected)}


def bind(sha, node, ai):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("full lowercase source SHA required")
    if Path(node).resolve() == Path(ai).resolve():
        raise ValueError("component paths must be distinct")
    return {
        "schema": "irexpro-combined-runtime-candidate-v1",
        "sourceSha": sha,
        "status": "CANDIDATE_ONLY_NOT_DEPLOYABLE",
        "components": {"node": verify_component(node, "node", sha),
                       "ai": verify_component(ai, "ai", sha)},
        "outstanding": ["artifact authenticity and approval", "target interpreter and OS-library compatibility",
                        "approved external models and configuration", "database compatibility",
                        "clean-host service integration", "verified release rollback"],
    }


def verify_bound(sha, node, ai, manifest, evidence):
    """Recompute the bound record; authentication is a separate prerequisite.

    The caller must verify both manifest and evidence attestations before this
    function is used for a trusted main delivery. A successful local comparison
    alone proves consistency, not provenance or deployment approval.
    """
    manifest, evidence = Path(manifest), Path(evidence)
    for path in (manifest, evidence):
        if path.is_symlink() or not path.is_file():
            raise ValueError("bound manifest and evidence must be regular files")
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate bound manifest key")
            result[key] = value
        return result
    expected = json.loads(manifest.read_text(encoding="utf-8"),
                          object_pairs_hook=unique_object)
    actual = bind(sha, node, ai)
    # Canonical serialization distinguishes numeric types and boolean values.
    if json.dumps(expected, sort_keys=True) != json.dumps(actual, sort_keys=True):
        raise ValueError("bound manifest mismatch")
    fields = {}
    for line in evidence.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        if not sep or not key or not value or key in fields:
            raise ValueError("invalid rehearsal evidence")
        fields[key] = value
    required = {
        "source_sha": sha,
        "packaged_api_startup": "PASS",
        "clean_candidate_layout": "PASS",
        "launch_contract": "PASS",
        "auxiliary_core_restart_rehearsal": "PASS",
        "observation_runtime_static_closure": "PASS",
        "concurrent_core_services": "PASS",
        "ai_paper_scheduler_disabled": "PASS",
        "web_login": "PASS",
        "admin_route": "PASS",
        "api_dependency_readiness": "PASS",
        "protected_route_unauthenticated": "401",
        "scope": "disposable_packaged_schema_restore",
        "network": "internal_no_egress",
        "broker_authority": "NONE",
        "result": "PASS",
        "not_a_production_release_or_rollback_certification": "true",
    }
    if any(fields.get(key) != value for key, value in required.items()):
        raise ValueError("rehearsal evidence mismatch")
    prior_upgrade_checks = {
        "prior_compiled_migration_prefix": "PASS",
        "prior_schema_upgrade": "PASS",
        "prior_upgrade_matches_fresh_install": "PASS",
        "prior_upgraded_backup_restore": "PASS",
    }
    prior_upgrade_keys = set(prior_upgrade_checks) | {
        "prior_preupgrade_PACKAGED_MIGRATIONS", "prior_upgraded_backup_sha256",
    }
    prior_keys = prior_upgrade_keys | {
        "prior_source_sha", "prior_runtime_rollback", "prior_compiled_migrations_identical",
    }
    if prior_keys.intersection(fields):
        previous = fields.get("prior_source_sha", "")
        if (not re.fullmatch(r"[0-9a-f]{40}", previous) or previous == sha
                or fields.get("prior_runtime_rollback") != "PASS"):
            raise ValueError("invalid prior-runtime rollback evidence")
        if prior_upgrade_keys.intersection(fields):
            if ("prior_compiled_migrations_identical" in fields
                    or any(fields.get(k) != v for k, v in prior_upgrade_checks.items())
                    or not re.fullmatch(r"[0-9a-f]{64}", fields.get("prior_upgraded_backup_sha256", ""))):
                raise ValueError("invalid prior-runtime upgrade evidence")
            before = re.fullmatch(r"([1-9][0-9]*):([0-9a-f]{64})",
                                  fields.get("prior_preupgrade_PACKAGED_MIGRATIONS", ""))
            after = re.fullmatch(r"([1-9][0-9]*):([0-9a-f]{64})",
                                 fields.get("PACKAGED_MIGRATIONS", ""))
            if (not before or not after or int(before[1]) < 20 or int(before[1]) > int(after[1])
                    or ((before[1] == after[1]) != (before[2] == after[2]))):
                raise ValueError("invalid prior-runtime upgrade ledger evidence")
        elif fields.get("prior_compiled_migrations_identical") != "PASS":
            # Backwards compatibility for already signed predecessor artifacts.
            # The current hosted workflow separately requires the full new evidence.
            raise ValueError("invalid prior-runtime rollback evidence")
    legacy_checks = {
        "legacy_source_rebuilt_rollback": "PASS",
        "legacy_source_schema_fixture": "PASS",
        "legacy_ai_reuses_unchanged_candidate_package": "true",
        "actual_production_backup_restored": "false",
    }
    legacy_upgrade_checks = {
        "legacy_schema_upgrade": "PASS",
        "legacy_upgrade_matches_fresh_install": "PASS",
        "legacy_upgraded_backup_restore": "PASS",
        "legacy_migration_prefix_contract": "PASS",
        "legacy_ai_engine_identical": "PASS",
    }
    legacy_keys = set(legacy_checks) | set(legacy_upgrade_checks) | {
        "legacy_source_sha", "legacy_contract_mode", "legacy_preupgrade_PACKAGED_MIGRATIONS",
        "legacy_upgraded_backup_sha256",
    }
    if legacy_keys.intersection(fields):
        predecessor = fields.get("legacy_source_sha", "")
        if (prior_keys.intersection(fields)
                or not re.fullmatch(r"[0-9a-f]{40}", predecessor)
                or predecessor == sha
                or fields.get("legacy_contract_mode") not in {"strict", "source-advancing"}
                or any(fields.get(k) != v for k, v in (legacy_checks | legacy_upgrade_checks).items())
                or not re.fullmatch(r"[0-9a-f]{64}", fields.get("legacy_upgraded_backup_sha256", ""))):
            raise ValueError("invalid rebuilt legacy rollback evidence")
    if not re.fullmatch(r"[0-9a-f]{64}", fields.get("backup_sha256", "")):
        raise ValueError("invalid rehearsal backup digest")
    migrations = re.fullmatch(r"([1-9][0-9]*):[0-9a-f]{64}", fields.get("PACKAGED_MIGRATIONS", ""))
    if not migrations or int(migrations[1]) < 20:
        raise ValueError("invalid rehearsal migration inventory")
    if legacy_keys.intersection(fields):
        before = re.fullmatch(r"([1-9][0-9]*):([0-9a-f]{64})",
                              fields.get("legacy_preupgrade_PACKAGED_MIGRATIONS", ""))
        after = re.fullmatch(r"([1-9][0-9]*):([0-9a-f]{64})", fields["PACKAGED_MIGRATIONS"])
        if (not before or not after or int(before[1]) < 20 or int(before[1]) > int(after[1])
                or ((before[1] == after[1]) != (before[2] == after[2]))
                or (fields["legacy_contract_mode"] == "strict" and before[1] != after[1])):
            raise ValueError("invalid legacy schema upgrade ledger evidence")
    return actual


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--ai", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--output", type=Path)
    mode.add_argument("--verify-manifest", type=Path)
    parser.add_argument("--evidence", type=Path)
    args = parser.parse_args()
    if args.verify_manifest:
        if not args.evidence:
            parser.error("--verify-manifest requires --evidence")
        verify_bound(args.sha, args.node, args.ai, args.verify_manifest, args.evidence)
        print("Bound component integrity and rehearsal evidence PASS (candidate only)")
        return
    if args.evidence:
        parser.error("--evidence is only supported with --verify-manifest")
    record = bind(args.sha, args.node, args.ai)
    with args.output.open("x", encoding="utf-8") as handle:
        json.dump(record, handle, indent=2, sort_keys=True)
        handle.write("\n")


if __name__ == "__main__":
    main()
