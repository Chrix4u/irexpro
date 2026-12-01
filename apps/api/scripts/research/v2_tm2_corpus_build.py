#!/usr/bin/env python3
"""Build the TM2 replay corpus (new vintage) from every surviving source.

For each of the 78 eval-corpus months (2025-11..2026-11 x 6 pairs) pick the
byte-identical copy recorded by the dataset-beyond build manifest
(preferred: data/m1, then the 033618Z archive), the provider-revised
202603 from data/m1, the NEW 202611 vintage from the November acquisition
(renamed to the corpus convention), and disclose the two missing months.
Writes data/m1-tm2-replay-20261130/<PAIR>_<YYYYMM>_M1.csv (+ manifest
sidecars where available) and corpus-vintage.json. Never writes to data/m1
or data/m1-beyondwin. Research-only.
"""
import hashlib
import json
import shutil
from pathlib import Path

DATA = Path("/home/z/my-project/data")
OUT = DATA / "m1-tm2-replay-20261130"
RUNS = Path("/home/z/my-project/repo/runs/v2-sig-campaign-20261129")
PAIRS = ("EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF")
MONTHS = [f"{y}{m:02d}" for y, m in [(2025, 11), (2025, 12), (2026, 1), (2026, 2),
                                       (2026, 3), (2026, 4), (2026, 5), (2026, 6),
                                       (2026, 7), (2026, 8), (2026, 9), (2026, 10),
                                       (2026, 11)]]
SOURCES = [("data/m1", DATA / "m1"),
           ("archive-033618Z", DATA / "archives" / "m1-canonical-corpus-20261130T033618Z" / "files")]


def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


man = json.load(open(RUNS / "dataset-beyond-20261130" / "corpus-manifest.json"))
recorded = {x["file"].split("_")[1]: {} for x in []}
recorded = {}
for x in man["inputManifests"]:
    p, m = x["file"].split("_")[0], x["file"].split("_")[1]
    recorded[(p, m)] = x["sha256"]

OUT.mkdir(parents=True, exist_ok=True)
rows = []
for pair in PAIRS:
    for month in MONTHS:
        rec = recorded[(pair, month)]
        chosen = None
        for sname, sdir in SOURCES:
            f = sdir / f"{pair}_{month}_M1.csv"
            if f.exists() and sha(f) == rec:
                chosen = (sname, f, "IDENTICAL_TO_DATASET_BUILD")
                break
        if chosen is None and month == "202603":
            f = DATA / "m1" / f"{pair}_{month}_M1.csv"
            if f.exists():
                chosen = ("data/m1 (HistData server-side revision)", f,
                          "REVISED_PROVIDER_202603")
        if chosen is None and month == "202611":
            f = DATA / "m1-november-20261130" / f"{pair}_20261101-20261201_M1.csv"
            if f.exists():
                chosen = ("m1-november-20261130 (new acquisition)", f,
                          "NEW_VINTAGE_202611")
        if chosen is None:
            rows.append({"pair": pair, "month": month, "status": "MISSING",
                         "recordedSha256": rec, "file": None, "source": None,
                         "sha256": None})
            continue
        sname, src, status = chosen
        dst = OUT / f"{pair}_{month}_M1.csv"
        shutil.copyfile(src, dst)
        msrc = src.parent / f"{pair}_{month}_M1.manifest.json"
        if msrc.exists() and msrc != dst:
            # keep the sidecar under the corpus convention name
            shutil.copyfile(msrc, OUT / f"{pair}_{month}_M1.manifest.json")
        rows.append({"pair": pair, "month": month, "status": status,
                     "recordedSha256": rec, "file": dst.name, "source": sname,
                     "sha256": sha(dst)})
summary = {}
for r in rows:
    summary[r["status"]] = summary.get(r["status"], 0) + 1
vintage = {
    "artifact": "tm2-replay-corpus-vintage",
    "purpose": "decision-grid rebuild on the new corpus vintage (Amendment #4 §7)",
    "datasetBuildManifest": "runs/v2-sig-campaign-20261129/dataset-beyond-20261130/corpus-manifest.json",
    "months": 78, "summary": summary,
    "disclosure": "IDENTICAL months are proven by sha256 against the dataset "
                  "build manifest; REVISED months are provider-side revisions "
                  "(clock transformation verified separately); NEW_VINTAGE is "
                  "the November 2026 acquisition; MISSING months could not be "
                  "recovered (Dukascopy 429/timeouts). Original byte identity "
                  "and complete restoration are NOT claimed.",
    "files": rows,
}
(OUT / "corpus-vintage.json").write_text(json.dumps(vintage, indent=1))
print(json.dumps(summary, indent=1))
print("missing:", [(r["pair"], r["month"]) for r in rows if r["status"] == "MISSING"])
print("revised:", [(r["pair"], r["month"]) for r in rows if r["status"].startswith("REVISED")])
print("->", OUT)
