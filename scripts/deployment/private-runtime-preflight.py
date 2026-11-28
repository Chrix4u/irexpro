"""Read-only compatibility check for an independently approved private inventory.

Never prints secret values, asset names or digests. Does not authenticate the
inventory, select models, change configuration, or invoke a service manager.
Run as the intended service identity with a privately provisioned inventory.
"""
import argparse
import hashlib
import json
import os
import re
import stat
from pathlib import Path, PurePosixPath


def regular_private(root, relative):
    if not isinstance(relative, str) or not relative:
        raise ValueError("invalid private file reference")
    name = PurePosixPath(relative)
    if name.is_absolute() or ".." in name.parts or not name.parts:
        raise ValueError("invalid private file reference")
    current = root
    for segment in name.parts:
        current = current / segment
        if current.is_symlink():
            raise ValueError("symlink in private file reference")
    if current.resolve(strict=True) != current or not current.is_file():
        raise ValueError("private regular file required")
    metadata = current.stat()
    if metadata.st_uid != os.geteuid() or stat.S_IMODE(metadata.st_mode) & 0o077:
        raise ValueError("private file must be service-owned and owner-only")
    return current


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def unique(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate inventory field")
        out[key] = value
    return out


def verify(root, inventory, sha):
    root = Path(root)
    if root.is_symlink() or not root.is_dir() or root.resolve() != root:
        raise ValueError("canonical private inventory root required")
    meta = root.stat()
    if meta.st_uid != os.geteuid() or stat.S_IMODE(meta.st_mode) & 0o077:
        raise ValueError("private inventory root must be owner-only")
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("full release SHA required")
    path = regular_private(root, inventory)
    record = json.loads(path.read_text(), object_pairs_hook=unique)
    if set(record) != {"schema", "sourceSha", "configuration", "models"} or record["schema"] != 1 or record["sourceSha"] != sha:
        raise ValueError("unexpected private inventory schema or revision")
    config = record["configuration"]
    models = record["models"]
    if not isinstance(config, dict) or set(config) != {"api", "ai"}:
        raise ValueError("exact API and AI configuration records required")
    if not isinstance(models, list) or not models:
        raise ValueError("explicit model inventory required")
    seen = {path}
    for item in list(config.values()) + models:
        if not isinstance(item, dict) or set(item) != {"file", "sha256"}:
            raise ValueError("invalid private inventory item")
        expected = item["sha256"]
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ValueError("invalid private file checksum")
        file = regular_private(root, item["file"])
        if file in seen:
            raise ValueError("duplicate private file")
        seen.add(file)
        if file.stat().st_size == 0 or digest(file) != expected:
            raise ValueError("empty or changed private file")
    return {"sourceSha": sha, "configurationFilesVerified": len(config),
            "modelFilesVerified": len(models), "status": "LOCAL_INTEGRITY_ONLY_NOT_DEPLOYABLE"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--inventory", default="inventory.json")
    parser.add_argument("--sha", required=True)
    args = parser.parse_args()
    try:
        result = verify(args.root, args.inventory, args.sha)
    except (OSError, ValueError, TypeError, KeyError):
        raise SystemExit("Private compatibility preflight refused; inspect locally")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
