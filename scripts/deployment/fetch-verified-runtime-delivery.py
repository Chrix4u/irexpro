"""Fetch and authenticate exact-main hosted runtime artifacts, without activation.

Use the reviewed verifier from a trusted administrative location. The operator
supplies an independently approved SHA and its successful hosted run ID.
No builds, dependency installation, database writes, service changes or
trading actions. An authenticated delivery is NOT operational certification.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import zipfile

REPO = "Chrix4u/irexpro"
WORKFLOW = ".github/workflows/hosted-runtime-build.yml"
LIMIT = 2 * 1024**3
MEMBERS = {
    "node": {"api.tar.gz", "web.tar.gz", "admin.tar.gz", "SOURCE_SHA",
             "STATUS", "BUILD_ABI", "TARGET_ABI_SMOKE", "SHA256SUMS"},
    "ai": {"ai-runtime.tar.gz", "SOURCE_SHA", "STATUS", "TARGET_ABI_SMOKE", "SHA256SUMS"},
    "manifest": {"runtime-manifest.json", "packaged-schema-evidence.txt"},
}


def api_json(endpoint):
    return json.loads(subprocess.check_output(
        ["gh", "api", endpoint], stderr=subprocess.DEVNULL, timeout=60))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate_run(run, sha, run_id, main_sha):
    require(re.fullmatch(r"[0-9a-f]{40}", sha) is not None, "invalid approved SHA")
    require(main_sha == sha, "approved SHA no longer exact main")
    require(run.get("id") == run_id and run.get("head_sha") == sha
            and run.get("head_branch") == "main" and run.get("event") == "push"
            and run.get("status") == "completed" and run.get("conclusion") == "success"
            and run.get("path") == WORKFLOW
            and (run.get("repository") or {}).get("full_name") == REPO
            and (run.get("head_repository") or {}).get("full_name") == REPO,
            "run is not the successful exact-main hosted workflow")


def select_artifacts(response, sha):
    expected = {
        "node": "irexpro-node-runtime-candidate-" + sha,
        "ai": "irexpro-ai-runtime-candidate-" + sha,
        "manifest": "irexpro-combined-runtime-manifest-" + sha,
    }
    rows = response.get("artifacts")
    require(isinstance(rows, list) and response.get("total_count") == len(rows),
            "artifact listing incomplete")
    chosen = {}
    for kind, name in expected.items():
        matches = [x for x in rows if x.get("name") == name]
        require(len(matches) == 1, "missing or duplicate exact-revision artifact")
        a = matches[0]
        require(type(a.get("id")) is int and a["id"] > 0 and a.get("expired") is False
                and type(a.get("size_in_bytes")) is int and 0 < a["size_in_bytes"] <= LIMIT
                and re.fullmatch(r"sha256:[0-9a-f]{64}", a.get("digest") or ""),
                "artifact identity, size, expiry or digest invalid")
        chosen[kind] = a
    require(len({a["id"] for a in chosen.values()}) == 3, "artifact IDs overlap")
    return chosen


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def open_private(path, text=False):
    # A parent default POSIX ACL can override umask on file creation.
    # Request owner-only mode explicitly and verify the open descriptor.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.geteuid()
                and meta.st_nlink == 1 and stat.S_IMODE(meta.st_mode) == 0o600,
                "unsafe delivery file")
        return os.fdopen(fd, "w" if text else "wb")
    except BaseException:
        os.close(fd)
        raise


def extract_zip(archive, target, metadata, kind):
    require(archive.is_file() and not archive.is_symlink(), "invalid downloaded archive")
    require(archive.stat().st_size == metadata["size_in_bytes"]
            and "sha256:" + digest(archive) == metadata["digest"],
            "downloaded archive integrity mismatch")
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        require(len(infos) == len(MEMBERS[kind])
                and {x.filename for x in infos} == MEMBERS[kind],
                "unexpected or duplicate archive entries")
        require(sum(x.file_size for x in infos) <= LIMIT, "archive expansion limit")
        for item in infos:
            mode = item.external_attr >> 16
            require(not item.is_dir() and stat.S_IFMT(mode) in (0, stat.S_IFREG),
                    "archive member is not a regular file")
        target.mkdir(mode=0o700)
        for item in infos:
            with z.open(item) as source, open_private(target / item.filename) as output:
                shutil.copyfileobj(source, output)


def attest(file, sha):
    subprocess.run(["gh", "attestation", "verify", str(file),
                    "--repo", REPO, "--signer-workflow", REPO + "/" + WORKFLOW,
                    "--source-ref", "refs/heads/main", "--source-digest", sha,
                    "--deny-self-hosted-runners"],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)


def main_sha():
    return api_json("repos/" + REPO + "/git/ref/heads/main")["object"]["sha"]


def deliver(sha, run_id, root):
    validate_run(api_json(f"repos/{REPO}/actions/runs/{run_id}"),
                 sha, run_id, main_sha())
    artifacts = select_artifacts(api_json(
        f"repos/{REPO}/actions/runs/{run_id}/artifacts?per_page=100"), sha)
    root = Path(root)
    parent = root.parent
    require(root.is_absolute() and parent.resolve(strict=True) == parent
            and parent.is_dir() and parent.stat().st_uid == os.geteuid()
            and not (stat.S_IMODE(parent.stat().st_mode) & 0o077)
            and not root.exists() and not root.is_symlink(),
            "new delivery directory under canonical private parent required")
    os.umask(0o077)
    root.mkdir(mode=0o700)
    # Authenticate the tiny manifest before transferring large archives.
    for kind in ("manifest", "node", "ai"):
        meta = artifacts[kind]
        archive = root / (kind + ".zip")
        with open_private(archive) as stream:
            subprocess.run(["gh", "api", f"repos/{REPO}/actions/artifacts/{meta['id']}/zip"],
                           stdout=stream, stderr=subprocess.DEVNULL, check=True, timeout=900)
        extract_zip(archive, root / kind, meta, kind)
        archive.unlink()
        if kind == "manifest":
            for filename in sorted(MEMBERS["manifest"]):
                attest(root / kind / filename, sha)
    spec = importlib.util.spec_from_file_location(
        "runtime_binder", Path(__file__).with_name("bind-runtime-candidates.py"))
    binder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(binder)
    binder.verify_bound(sha, root / "node", root / "ai",
                        root / "manifest/runtime-manifest.json",
                        root / "manifest/packaged-schema-evidence.txt")
    require(main_sha() == sha, "main changed during delivery")
    receipt = {"sourceSha": sha, "runId": run_id,
               "artifacts": {k: {"id": a["id"], "digest": a["digest"]} for k, a in artifacts.items()},
               "status": "AUTHENTICATED_DELIVERY_NOT_ACTIVATED"}
    with open_private(root / "DELIVERY.json", text=True) as handle:
        json.dump(receipt, handle, indent=2, sort_keys=True)
        handle.write("\n")
    return receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approved-sha", required=True)
    parser.add_argument("--run-id", required=True, type=int)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        result = deliver(args.approved_sha, args.run_id, args.output)
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        # Raw command output may contain credentials; do not publish it.
        if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError):
            print("Delivery refused: " + str(error))
        else:
            print("Delivery refused: verification or transfer failed")
        raise SystemExit(1)
    print(json.dumps(result, sort_keys=True))
