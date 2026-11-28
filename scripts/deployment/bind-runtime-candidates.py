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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--ai", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    record = bind(args.sha, args.node, args.ai)
    with args.output.open("x", encoding="utf-8") as handle:
        json.dump(record, handle, indent=2, sort_keys=True)
        handle.write("\n")


if __name__ == "__main__":
    main()
