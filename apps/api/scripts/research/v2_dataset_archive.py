#!/usr/bin/env python3
"""V2 dataset archive — durable, versioned historical-data archives (P5).

The 2026-11-30 corpus-loss incident (26+ canonical M1 months present in
the frozen dataset's provenance but absent from the sandbox, silently
shrinking every simulation corpus) made operator Priority 5 concrete:
historical data must live in exportable, versioned, integrity-verified
archives — never exclusively in temporary sandbox storage.

Commands (all offline; no network, no trading, research-only):

  census    Inventory a data directory against its pinned per-file
            manifests: present / missing / hash-verified / hash-mismatch.
            This is the restoration bill of materials.

  build     Snapshot a data directory into a versioned archive:
            raw source files + canonical candles, per-file SHA-256,
            dataset versioning, vintage labels (original vs revised
            provider vintages), resumable (already-verified files are
            skipped).

  verify    Re-hash an archive against its manifest (fail-closed).

  restore   Resumable, hash-verified restoration of an archive into a
            target directory; a .restore-state.json file tracks
            progress so interrupted restores continue where they left
            off; every restored file is re-verified after copy.

  index     List archive versions and the file-level differences between
            consecutive versions (vintage transitions made explicit).

Usage:
  python3 v2_dataset_archive.py census  --data-dir DIR
  python3 v2_dataset_archive.py build   --data-dir DIR --out DIR --name NAME
                                        [--vintage original|revised]
                                        [--hardlink] [--class-map JSON]
  python3 v2_dataset_archive.py verify  --archive DIR
  python3 v2_dataset_archive.py restore --archive DIR --target DIR
  python3 v2_dataset_archive.py index   --archives-root DIR

Research-only. Never order authority. No production imports.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

TOOL_VERSION = "1.0.0"
MANIFEST_NAME = "archive-manifest.json"
STATE_NAME = ".restore-state.json"
DEFAULT_CLASS_MAP = {
    ".csv": "canonical-candles",
    ".json": "raw-source-state",
    ".zip": "raw-source-archive",
    ".bi5": "raw-source-archive",
    ".npz": "processed-dataset",
    ".md": "documentation",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def classify(path: Path, class_map: dict) -> str:
    return class_map.get(path.suffix.lower(), "other")


def load_pinned_manifest(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


# ─── census ───────────────────────────────────────────────────────────────
def cmd_census(args) -> int:
    data_dir = Path(args.data_dir)
    if not data_dir.is_dir():
        print(f"CENSUS_ABORTED: not a directory: {data_dir}")
        return 2
    csvs = sorted(data_dir.glob("*_M1.csv"))
    manifests = {m.name[:-len("_M1.manifest.json")]: m
                 for m in data_dir.glob("*_M1.manifest.json")}
    present, missing, hash_ok, hash_bad, no_manifest = [], [], 0, [], []
    for csv in csvs:
        base = csv.name[:-len("_M1.csv")]
        present.append(base)
        man = manifests.get(base)
        if man is None:
            no_manifest.append(csv.name)
            continue
        pinned = load_pinned_manifest(man).get("dataset_sha256")
        if not pinned:
            no_manifest.append(csv.name)
            continue
        if sha256_file(csv) == pinned:
            hash_ok += 1
        else:
            hash_bad.append(csv.name)
    expected = set(manifests)
    have = {p.name[:-len("_M1.csv")] for p in csvs}
    missing = sorted(expected - have)
    report = {
        "artifact": "dataset-census",
        "dataDir": str(data_dir),
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "csvFiles": len(csvs),
        "manifests": len(manifests),
        "hashVerifiedOk": hash_ok,
        "hashMismatches": hash_bad,
        "withoutVerifiableManifest": no_manifest,
        "missingCsvs": [f"{m}_M1.csv" for m in missing],
        "missingCount": len(missing),
        "note": "missingCsvs = manifests present whose data file is "
                "absent (the restoration bill of materials); "
                "hashMismatches = present files whose SHA-256 disagrees "
                "with the pinned manifest",
    }
    out = Path(args.out) if args.out else None
    text = json.dumps(report, indent=1) + "\n"
    if out:
        out.write_text(text, encoding="utf-8")
        print(f"census -> {out}")
    else:
        print(text)
    print(f"summary: {len(csvs)} csvs, {len(manifests)} manifests, "
          f"{len(missing)} missing, {len(hash_bad)} hash mismatches")
    return 0


# ─── build ────────────────────────────────────────────────────────────────
def cmd_build(args) -> int:
    data_dir = Path(args.data_dir)
    out_root = Path(args.out)
    if not data_dir.is_dir():
        print(f"BUILD_ABORTED: not a directory: {data_dir}")
        return 2
    if args.vintage not in ("original", "revised"):
        print("BUILD_ABORTED: --vintage must be 'original' or 'revised'")
        return 2
    class_map = dict(DEFAULT_CLASS_MAP)
    if args.class_map:
        class_map.update(json.loads(Path(args.class_map).read_text()))
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    version_id = f"{args.name}-{stamp}"
    version_dir = out_root / version_id
    resume = False
    if version_dir.exists():
        if args.resume:
            prev = json.loads(
                (version_dir / MANIFEST_NAME).read_text(encoding="utf-8"))
            if prev.get("vintage") != args.vintage:
                print(f"BUILD_ABORTED: {version_dir} holds a "
                      f"{prev.get('vintage')}-vintage archive; a "
                      f"{args.vintage}-vintage build must be a NEW "
                      f"version (vintages are never merged)")
                return 2
            resume = True
        else:
            # same-second collision: a fresh build is a NEW version,
            # never a silent merge into an existing one
            k = 2
            while (out_root / f"{version_id}-{k}").exists():
                k += 1
            version_id = f"{version_id}-{k}"
            version_dir = out_root / version_id
    files_dir = version_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)

    manifest_path = version_dir / MANIFEST_NAME
    entries = []
    if resume and manifest_path.exists():
        # resumable build: keep verified entries from a previous attempt
        prev = json.loads(manifest_path.read_text(encoding="utf-8"))
        entries = prev.get("files", [])
    done = {e["path"]: e for e in entries}

    paths = sorted(p for p in data_dir.rglob("*") if p.is_file()
                   and not p.name.startswith("."))
    n_new, n_skipped = 0, 0
    for p in paths:
        rel = str(p.relative_to(data_dir))
        dest = files_dir / rel
        if rel in done and dest.exists() \
                and sha256_file(dest) == done[rel]["sha256"]:
            n_skipped += 1
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        if args.hardlink:
            if dest.exists():
                dest.unlink()
            os.link(p, dest)
        else:
            dest.write_bytes(p.read_bytes())
        digest = sha256_file(dest)
        if digest != sha256_file(p):
            print(f"BUILD_ABORTED: copy hash mismatch for {rel}")
            return 2
        done[rel] = {"path": rel, "sha256": digest,
                     "bytes": p.stat().st_size,
                     "class": classify(p, class_map)}
        n_new += 1

    manifest = {
        "artifact": "v2-dataset-archive",
        "toolVersion": TOOL_VERSION,
        "archiveName": args.name,
        "versionId": version_id,
        "vintage": args.vintage,
        "label": args.label or "",
        "sourceDataDir": str(data_dir),
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fileCount": len(done),
        "files": sorted(done.values(), key=lambda e: e["path"]),
        "classes": sorted({e["class"] for e in done.values()}),
        "resumable": True,
        "integrity": "per-file SHA-256; verify with `verify`",
        "note": "Durable dataset archive. Original and revised provider "
                "vintages are separate archive versions, never merged; "
                "restoration is resumable and hash-verified.",
    }
    manifest_path.write_text(json.dumps(manifest, indent=1) + "\n",
                             encoding="utf-8")
    print(f"archive version {version_id}: {len(done)} files "
          f"({n_new} new, {n_skipped} resumed) -> {version_dir}")
    print(f"vintage={args.vintage} classes={manifest['classes']}")
    return 0


# ─── verify ───────────────────────────────────────────────────────────────
def cmd_verify(args) -> int:
    version_dir = Path(args.archive)
    manifest_path = version_dir / MANIFEST_NAME
    if not manifest_path.is_file():
        print(f"VERIFY_ABORTED: no {MANIFEST_NAME} in {version_dir}")
        return 2
    man = json.loads(manifest_path.read_text(encoding="utf-8"))
    bad, missing = [], []
    for e in man["files"]:
        f = version_dir / "files" / e["path"]
        if not f.is_file():
            missing.append(e["path"])
            continue
        if sha256_file(f) != e["sha256"]:
            bad.append(e["path"])
    if missing or bad:
        print(f"VERIFY_FAILED: {len(missing)} missing, {len(bad)} "
              f"hash mismatches (first: "
              f"{(missing + bad)[:3]})")
        return 1
    print(f"VERIFY_OK[{man['versionId']}]: {man['fileCount']} files, "
          f"vintage={man['vintage']}, all SHA-256 verified")
    return 0


# ─── restore ──────────────────────────────────────────────────────────────
def cmd_restore(args) -> int:
    version_dir = Path(args.archive)
    manifest_path = version_dir / MANIFEST_NAME
    if not manifest_path.is_file():
        print(f"RESTORE_ABORTED: no {MANIFEST_NAME} in {version_dir}")
        return 2
    man = json.loads(manifest_path.read_text(encoding="utf-8"))
    target = Path(args.target)
    target.mkdir(parents=True, exist_ok=True)
    state_path = target / STATE_NAME
    state = {"restored": {}}
    if state_path.exists():
        state = json.loads(state_path.read_text(encoding="utf-8"))
    n_new, n_skip = 0, 0
    for e in man["files"]:
        rel = e["path"]
        src = version_dir / "files" / rel
        dest = target / rel
        if not src.is_file():
            print(f"RESTORE_ABORTED: archive file missing: {rel}")
            return 1
        if rel in state["restored"] and dest.exists() \
                and sha256_file(dest) == e["sha256"]:
            n_skip += 1
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(src.read_bytes())
        if sha256_file(dest) != e["sha256"]:
            print(f"RESTORE_ABORTED: post-copy hash mismatch: {rel}")
            return 1
        state["restored"][rel] = e["sha256"]
        state_path.write_text(json.dumps(state, indent=1), encoding="utf-8")
        n_new += 1
    print(f"restored {n_new} files ({n_skip} resumed) from "
          f"{man['versionId']} -> {target}")
    print("all restored files SHA-256 verified against the archive manifest")
    return 0


# ─── index ────────────────────────────────────────────────────────────────
def cmd_index(args) -> int:
    root = Path(args.archives_root)
    versions = []
    for man in sorted(root.glob(f"*/{MANIFEST_NAME}")):
        m = json.loads(man.read_text(encoding="utf-8"))
        versions.append(m)
    versions.sort(key=lambda m: m["versionId"])
    for i, m in enumerate(versions):
        print(f"{m['versionId']}  vintage={m['vintage']}  "
              f"files={m['fileCount']}  label={m.get('label', '')}")
        if i > 0:
            prev = {e["path"]: e["sha256"] for e in versions[i - 1]["files"]}
            cur = {e["path"]: e["sha256"] for e in m["files"]}
            added = sorted(set(cur) - set(prev))
            removed = sorted(set(prev) - set(cur))
            changed = sorted(p for p in set(cur) & set(prev)
                             if cur[p] != prev[p])
            if added or removed or changed:
                print(f"  vs previous: +{len(added)} files "
                      f"(e.g. {added[:2]}), -{len(removed)} files "
                      f"(e.g. {removed[:2]}), {len(changed)} "
                      f"content-changed (e.g. {changed[:2]})")
    if not versions:
        print(f"no archives under {root}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("census", help="inventory a data dir vs pinned manifests")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--out", default=None)
    p.set_defaults(fn=cmd_census)

    p = sub.add_parser("build", help="snapshot a data dir into a versioned archive")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--name", required=True)
    p.add_argument("--vintage", default="original",
                   choices=("original", "revised"))
    p.add_argument("--label", default=None)
    p.add_argument("--hardlink", action="store_true")
    p.add_argument("--resume", action="store_true",
                   help="resume the latest same-vintage version instead "
                        "of creating a new one")
    p.add_argument("--class-map", default=None)
    p.set_defaults(fn=cmd_build)

    p = sub.add_parser("verify", help="verify an archive against its manifest")
    p.add_argument("--archive", required=True)
    p.set_defaults(fn=cmd_verify)

    p = sub.add_parser("restore", help="resumable hash-verified restore")
    p.add_argument("--archive", required=True)
    p.add_argument("--target", required=True)
    p.set_defaults(fn=cmd_restore)

    p = sub.add_parser("index", help="list archive versions and diffs")
    p.add_argument("--archives-root", required=True)
    p.set_defaults(fn=cmd_index)

    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
