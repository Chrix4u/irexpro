"""Install an authenticated runtime into a new inactive release directory.

This is the operational extraction stage, not a service switch. It consumes
an independently approved exact-main delivery from fetch-verified-runtime-
delivery.py, rechecks provenance and bound contents, stages in a private
temporary directory and publishes a complete immutable-revision layout.
No service starts, database writes, configuration transfer or order actions.
"""
import argparse
import contextlib
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


delivery = load_module("runtime_delivery", "fetch-verified-runtime-delivery.py")
stager = load_module("runtime_stager", "stage-runtime-candidate.py")
contract = load_module("runtime_contract", "candidate-service-contract.py")
abi = load_module("runtime_abi", "verify-target-runtime-abi.py")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def private_directory(directory):
    directory = Path(directory)
    require(directory.is_absolute() and directory.is_dir() and not directory.is_symlink()
            and directory.resolve(strict=True) == directory,
            "canonical private directory required")
    meta = directory.stat()
    require(meta.st_uid == os.geteuid() and not (stat.S_IMODE(meta.st_mode) & 0o077),
            "directory must be owner-only")
    return directory


def private_file(path):
    path = Path(path)
    require(path.is_file() and not path.is_symlink() and path.resolve(strict=True) == path,
            "canonical regular delivery file required")
    meta = path.stat()
    require(meta.st_uid == os.geteuid() and not (stat.S_IMODE(meta.st_mode) & 0o077)
            and meta.st_nlink == 1, "delivery file must be private and unaliased")
    return path


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate receipt key")
        result[key] = value
    return result


def verify_delivery(source, sha, run_id):
    source = private_directory(source)
    require({x.name for x in source.iterdir()} == {"node", "ai", "manifest", "DELIVERY.json"},
            "unexpected or incomplete delivery layout")
    delivery.validate_run(delivery.api_json(f"repos/{delivery.REPO}/actions/runs/{run_id}"),
                          sha, run_id, delivery.main_sha())
    chosen = delivery.select_artifacts(delivery.api_json(
        f"repos/{delivery.REPO}/actions/runs/{run_id}/artifacts?per_page=100"), sha)
    receipt = json.loads(private_file(source / "DELIVERY.json").read_text(),
                         object_pairs_hook=unique_object)
    expected = {"sourceSha": sha, "runId": run_id,
                "artifacts": {k: {"id": a["id"], "digest": a["digest"]} for k, a in chosen.items()},
                "status": "AUTHENTICATED_DELIVERY_NOT_ACTIVATED"}
    require(receipt == expected, "delivery receipt does not match current trusted run")
    for kind, names in delivery.MEMBERS.items():
        directory = private_directory(source / kind)
        require({p.name for p in directory.iterdir()} == names, "unexpected delivery members")
        for filename in names:
            private_file(directory / filename)
    manifest = source / "manifest/runtime-manifest.json"
    evidence = source / "manifest/packaged-schema-evidence.txt"
    for file in (manifest, evidence):
        delivery.attest(file, sha)
    stager.binder.verify_bound(sha, source / "node", source / "ai", manifest, evidence)
    return receipt


@contextlib.contextmanager
def stage_lock(root):
    path = root / ".stage.lock"
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                and info.st_nlink == 1 and not (stat.S_IMODE(info.st_mode) & 0o077),
                "unsafe staging lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def install(source, release_root, sha, run_id):
    os.umask(0o077)
    source = private_directory(source)
    root = private_directory(release_root)
    require(not source.is_relative_to(root) and not root.is_relative_to(source),
            "delivery and release roots must be disjoint")
    require(len(sha) == 40 and all(c in "0123456789abcdef" for c in sha),
            "invalid approved SHA")
    require(type(run_id) is int and run_id > 0, "invalid run ID")
    final = root / sha
    with stage_lock(root):
        require(not final.exists() and not final.is_symlink(), "release already present")
        receipt = verify_delivery(source, sha, run_id)
        target_abi = abi.verify(source)
        # Only this function's newly created scratch tree is cleaned on failure.
        # Existing releases, configurations, logs and the current pointer are untouched.
        scratch = Path(tempfile.mkdtemp(prefix=".install-", dir=root))
        try:
            candidate = scratch / sha
            stager.stage(sha, source / "node", source / "ai",
                         source / "manifest/runtime-manifest.json", candidate)
            contract.load(candidate, sha)
            require(delivery.main_sha() == sha, "main changed during installation")
            evidence_root = candidate / "release-evidence"
            evidence_root.mkdir(mode=0o700)
            for name in ("runtime-manifest.json", "packaged-schema-evidence.txt"):
                with (source / "manifest" / name).open("rb") as inp, (evidence_root / name).open("xb") as out:
                    shutil.copyfileobj(inp, out)
            record = {**receipt, "status": "AUTHENTICATED_STAGED_NOT_ACTIVATED",
                      "targetAbi": target_abi,
                      "requires": ["operator and independent release approval",
                                   "private configuration and model compatibility",
                                   "maintenance coordination and quiescence",
                                   "approved rollback and service cutover"]}
            with (evidence_root / "INSTALLATION.json").open("x") as handle:
                json.dump(record, handle, indent=2, sort_keys=True)
                handle.write("\n")
            # No current symlink is changed; the final path is published only once
            # extraction, launch contract and evidence are complete.
            require(not final.exists() and not final.is_symlink(), "release path changed")
            os.rename(candidate, final)
            return {"sourceSha": sha, "runId": run_id, "status": record["status"]}
        finally:
            shutil.rmtree(scratch)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approved-sha", required=True)
    parser.add_argument("--run-id", required=True, type=int)
    parser.add_argument("--delivery", required=True, type=Path)
    parser.add_argument("--releases", required=True, type=Path)
    args = parser.parse_args()
    try:
        result = install(args.delivery, args.releases, args.approved_sha, args.run_id)
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit("Runtime installation refused; inspect private local evidence")
    print(json.dumps(result, sort_keys=True))
