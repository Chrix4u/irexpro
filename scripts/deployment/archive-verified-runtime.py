"""Archive exact signed hosted runtime candidates as durable release assets.

Only source-built hosted artifacts are accepted. Never reads VPS paths,
private models, database backups or deployment configuration. Archival is
not activation, current-runtime proof, or authorization to delete a release.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    obj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obj)
    return obj

delivery = load("delivery", "fetch-verified-runtime-delivery.py")
binder = load("binder", "bind-runtime-candidates.py")
stager = load("stager", "stage-runtime-candidate.py")
REPO = delivery.REPO
GATE = ".github/workflows/main-staging-release-gate.yml"
HOSTED = delivery.WORKFLOW
KINDS = ("manifest", "node", "ai")
STATUS = "VERIFIED_HOSTED_CANDIDATE_ARCHIVE_NOT_PRODUCTION_APPROVAL"

def require(ok, reason):
    if not ok:
        raise ValueError(reason)

def valid_sha(sha):
    require(isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha), "invalid source SHA")

def validate_run(run, sha, run_id, workflow):
    valid_sha(sha)
    require(type(run_id) is int and run_id > 0, "invalid run ID")
    require(run.get("id") == run_id and run.get("head_sha") == sha
            and run.get("head_branch") == "main" and run.get("event") == "push"
            and run.get("status") == "completed" and run.get("conclusion") == "success"
            and run.get("path") == workflow
            and (run.get("repository") or {}).get("full_name") == REPO
            and (run.get("head_repository") or {}).get("full_name") == REPO,
            "not the successful trusted main push run")

def verify_main_ancestor(comparison, sha):
    valid_sha(sha)
    require(comparison.get("status") in ("ahead", "identical")
            and (comparison.get("merge_base_commit") or {}).get("sha") == sha,
            "archive revision is not reachable from main")

def artifact_record(row):
    return {k: row[k] for k in ("id", "size_in_bytes", "digest")}

def record(sha, hosted_run, gate_run, artifacts):
    return {"schema": 1, "sourceSha": sha, "hostedRunId": hosted_run,
            "gateRunId": gate_run, "status": STATUS,
            "artifacts": {k: artifact_record(artifacts[k]) for k in KINDS}}

def validate_record(value, sha):
    valid_sha(sha)
    require(set(value) == {"schema", "sourceSha", "hostedRunId", "gateRunId", "status", "artifacts"}
            and value["schema"] == 1 and value["sourceSha"] == sha and value["status"] == STATUS,
            "archive metadata mismatch")
    require(all(type(value[x]) is int and value[x] > 0 for x in ("hostedRunId", "gateRunId")),
            "invalid archive run IDs")
    require(set(value["artifacts"]) == set(KINDS), "archive component mismatch")
    ids = set()
    for row in value["artifacts"].values():
        require(set(row) == {"id", "size_in_bytes", "digest"}
                and type(row["id"]) is int and row["id"] > 0
                and type(row["size_in_bytes"]) is int and 0 < row["size_in_bytes"] <= delivery.LIMIT
                and re.fullmatch(r"sha256:[0-9a-f]{64}", row["digest"] or ""),
                "invalid component metadata")
        ids.add(row["id"])
    require(len(ids) == len(KINDS), "archive component IDs overlap")

def verify_files(root, sha, stage=False):
    root = Path(root)
    files = {"ARCHIVE.json", "SHA256SUMS", *[k + ".zip" for k in KINDS]}
    require(root.is_dir() and not root.is_symlink() and root.resolve() == root,
            "canonical archive directory required")
    require({p.name for p in root.iterdir()} == files, "archive asset set mismatch")
    require(all(p.is_file() and not p.is_symlink() for p in root.iterdir()), "unsafe archive asset")
    value = json.loads((root / "ARCHIVE.json").read_text())
    validate_record(value, sha)
    expected = "".join(delivery.digest(root / name) + "  " + name + "\n"
                       for name in sorted(files - {"SHA256SUMS"}))
    require((root / "SHA256SUMS").read_text() == expected, "archive checksums mismatch")
    with tempfile.TemporaryDirectory(prefix="irexpro-archive-proof-") as scratch:
        scratch = Path(scratch)
        for kind in KINDS:
            delivery.extract_zip(root / (kind + ".zip"), scratch / kind,
                                 value["artifacts"][kind], kind)
            if kind == "manifest":
                for filename in sorted(delivery.MEMBERS["manifest"]):
                    delivery.attest(scratch / kind / filename, sha)
        manifest = scratch / "manifest/runtime-manifest.json"
        binder.verify_bound(sha, scratch / "node", scratch / "ai", manifest,
                            scratch / "manifest/packaged-schema-evidence.txt")
        if stage:
            # Disposable extraction, including path/link/config exclusion,
            # proves the downloadable artifact can reconstruct its layout.
            stager.stage(sha, scratch / "node", scratch / "ai", manifest, scratch / "candidate")
    return value

def prepare(sha, hosted_run, gate_run, root):
    valid_sha(sha)
    verify_main_ancestor(delivery.api_json(f"repos/{REPO}/compare/{sha}...main"), sha)
    for run_id, workflow in ((hosted_run, HOSTED), (gate_run, GATE)):
        validate_run(delivery.api_json(f"repos/{REPO}/actions/runs/{run_id}"),
                     sha, run_id, workflow)
    artifacts = delivery.select_artifacts(delivery.api_json(
        f"repos/{REPO}/actions/runs/{hosted_run}/artifacts?per_page=100"), sha)
    root = Path(root)
    require(root.is_absolute() and root.parent.resolve() == root.parent
            and not root.exists() and not root.is_symlink(), "new archive directory required")
    root.mkdir(mode=0o700)
    for kind in KINDS:
        row = artifacts[kind]
        with (root / (kind + ".zip")).open("xb") as stream:
            subprocess.run(["gh", "api", f"repos/{REPO}/actions/artifacts/{row['id']}/zip"],
                           stdout=stream, stderr=subprocess.DEVNULL, check=True, timeout=900)
        require((root / (kind + ".zip")).stat().st_size == row["size_in_bytes"]
                and "sha256:" + delivery.digest(root / (kind + ".zip")) == row["digest"],
                "hosted artifact digest mismatch")
    metadata = record(sha, hosted_run, gate_run, artifacts)
    (root / "ARCHIVE.json").write_text(json.dumps(metadata, indent=2, sort_keys=True) + "\n")
    (root / "SHA256SUMS").write_text("".join(
        delivery.digest(root / name) + "  " + name + "\n"
        for name in sorted(["ARCHIVE.json", *[k + ".zip" for k in KINDS]])))
    return verify_files(root, sha, stage=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--hosted-run", type=int)
    parser.add_argument("--gate-run", type=int)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    if args.verify:
        result = verify_files(args.bundle, args.sha, stage=True)
    else:
        require(os.environ.get("GITHUB_ACTIONS") == "true"
                and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
                "prepare only on disposable GitHub-hosted runner")
        require(args.hosted_run and args.gate_run, "both exact push run IDs required")
        result = prepare(args.sha, args.hosted_run, args.gate_run, args.bundle)
    print(json.dumps(result, sort_keys=True))

if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit("Runtime archive refused; inspect trusted-run and asset metadata")
