#!/usr/bin/env python3
"""
V2 dataset archive tests — build / verify / restore round-trip on a
temp fixture, resumability, vintage separation and the census bill of
materials (CI: python3 v2_dataset_archive_tests.py; stdlib only).
"""

import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_dataset_archive as arch

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


tmp = Path(tempfile.mkdtemp(prefix="archive-tests-"))
data = tmp / "data"
data.mkdir()
csv_a = data / "EURUSD_202601_M1.csv"
csv_a.write_text("timestamp,open,high,low,close\n"
                 "2026-01-04T00:00:00Z,1.03,1.03,1.03,1.03\n")
csv_b = data / "GBPUSD_202601_M1.csv"
csv_b.write_text("timestamp,open,high,low,close\n"
                 "2026-01-04T00:00:00Z,1.26,1.26,1.26,1.26\n")
state = data / "hx-backfill-state.json"
state.write_text('{"ok": true}')


def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


for f, s in ((csv_a, sha(csv_a)), (csv_b, sha(csv_b))):
    (data / f"{f.name[:-len('.csv')]}.manifest.json").write_text(
        json.dumps({"dataset_sha256": s, "instrument": f.name[:6]}))

# 1. census: everything present and hash-verified
rep = tmp / "census.json"
import contextlib
import io
with contextlib.redirect_stdout(io.StringIO()):
    check("census runs", arch.cmd_census(
        type("A", (), {"data_dir": str(data), "out": str(rep)})()) == 0)
c = json.loads(rep.read_text())
check("census finds 2 csvs, 2 manifests, 0 missing",
      c["csvFiles"] == 2 and c["manifests"] == 2
      and c["missingCount"] == 0 and c["hashVerifiedOk"] == 2)

# 2. census detects missing + hash mismatch
(csv_b).unlink()
with contextlib.redirect_stdout(io.StringIO()):
    arch.cmd_census(type("A", (), {"data_dir": str(data),
                                   "out": str(rep)})())
c = json.loads(rep.read_text())
check("census reports the missing month as the bill of materials",
      c["missingCount"] == 1 and c["missingCsvs"] == ["GBPUSD_202601_M1.csv"])
csv_b.write_text("timestamp,open,high,low,close\ntampered\n")
with contextlib.redirect_stdout(io.StringIO()):
    arch.cmd_census(type("A", (), {"data_dir": str(data),
                                   "out": str(rep)})())
c = json.loads(rep.read_text())
check("census flags hash mismatch vs pinned manifest",
      c["missingCount"] == 0 and c["hashMismatches"] == ["GBPUSD_202601_M1.csv"])

# 3. build + verify round-trip
archives = tmp / "archives"
bargs = type("A", (), {"data_dir": str(data), "out": str(archives),
                       "name": "test-corpus", "vintage": "original",
                       "label": "fixture", "hardlink": False,
                       "resume": False, "class_map": None})()
with contextlib.redirect_stdout(io.StringIO()):
    check("build succeeds", arch.cmd_build(bargs) == 0)
version_dir = next(archives.glob("test-corpus-*"))
man = json.loads((version_dir / "archive-manifest.json").read_text())
check("archive manifest carries version, vintage, hashes, classes",
      man["vintage"] == "original" and man["fileCount"] == 5
      and {e["class"] for e in man["files"]}
      == {"canonical-candles", "raw-source-state"}
      and all(len(e["sha256"]) == 64 for e in man["files"]))
vargs = type("A", (), {"archive": str(version_dir)})()
with contextlib.redirect_stdout(io.StringIO()):
    check("verify passes on the intact archive",
          arch.cmd_verify(vargs) == 0)

# 4. tamper detection
victim = version_dir / "files" / "EURUSD_202601_M1.csv"
victim.write_text("tampered")
with contextlib.redirect_stdout(io.StringIO()):
    check("verify fails on tampering", arch.cmd_verify(vargs) == 1)
victim.write_text((data / "EURUSD_202601_M1.csv").read_text())

# 5. resumable restore + post-copy verification
target = tmp / "restored"
rargs = type("A", (), {"archive": str(version_dir),
                       "target": str(target)})()
with contextlib.redirect_stdout(io.StringIO()):
    check("restore succeeds", arch.cmd_restore(rargs) == 0)
check("restored files hash-identical",
      sha(target / "EURUSD_202601_M1.csv") == sha(csv_a)
      and (target / ".restore-state.json").exists())
with contextlib.redirect_stdout(io.StringIO()):
    check("second restore resumes (skips verified)",
          arch.cmd_restore(rargs) == 0)

# 6. vintage separation: a revised vintage is a SEPARATE version
csv_a.write_text("timestamp,open,high,low,close\nrevised-bytes\n")
bargs2 = type("A", (), {"data_dir": str(data), "out": str(archives),
                        "name": "test-corpus", "vintage": "revised",
                        "label": "provider-redelivery", "hardlink": False,
                        "resume": False, "class_map": None})()
with contextlib.redirect_stdout(io.StringIO()):
    check("revised vintage builds as its own version",
          arch.cmd_build(bargs2) == 0)
versions = sorted(archives.glob("test-corpus-*"))
check("two distinct archive versions exist (no silent merge)",
      len(versions) == 2)
with contextlib.redirect_stdout(io.StringIO()) as idx_out:
    check("index runs", arch.cmd_index(
        type("A", (), {"archives_root": str(archives)})()) == 0)
check("index shows both vintages and the content diff",
      idx_out.getvalue().count("vintage=original") == 1
      and idx_out.getvalue().count("vintage=revised") == 1
      and "1 content-changed" in idx_out.getvalue())

shutil.rmtree(tmp)
print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all dataset archive tests passed")
