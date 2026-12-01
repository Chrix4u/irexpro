#!/usr/bin/env bash
# Candidate-only packaging on an ephemeral GitHub-hosted machine.
# No production configuration, model assets, credentials or broker network.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
[[ "$#" == 2 && "$1" =~ ^[0-9a-f]{40}$ && -n "${RUNNER_TEMP:-}" ]] || exit 2
sha="$1"; out="$2"
test "$(git rev-parse HEAD)" = "$sha"
test "$out" = "$RUNNER_TEMP/irexpro-ai-runtime"
mkdir -m 700 "$out"
scratch="$(mktemp -d "$RUNNER_TEMP/irexpro-ai.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/candidate" "$scratch/image" "$scratch/install" "$scratch/relocated"
# git archive confines payload to tracked runtime source and dependency contract.
git archive "$sha" services/ai-engine/app services/ai-engine/requirements.lock services/ai-engine/pyproject.toml \
  services/ai-engine/scripts/research_forming_candle_forward_score.py \
  services/ai-engine/scripts/research_forming_candle_learning.py \
  services/ai-engine/scripts/research_candle_formation_expert.py |
  tar -x --strip-components=2 -C "$scratch/candidate"
mkdir "$scratch/candidate/wheels"
python3 - "$scratch/candidate" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
for p in root.rglob("*"):
    if p.is_symlink() or p.name.startswith(".env") or p.name in {".npmrc", ".git", ".venv"}:
        raise SystemExit(f"unexpected runtime input: {p.relative_to(root)}")
PY
# Use the same distribution ABI and Python minor version as the target.
# Pin the exact reviewed hosted ABI base; update only through a reviewed release.
base='docker.io/library/almalinux@sha256:02df05719ef287ebd0df0a1eedb9172a00bd70703aed7b25660e426b8e0d6047'
docker pull "$base"
test -n "$base"
printf 'FROM %s\nRUN dnf -y install python3.11 python3.11-pip libgomp && dnf clean all\n' "$base" > "$scratch/image/Dockerfile"
docker build --iidfile "$scratch/image-id" "$scratch/image"
image="$(cat "$scratch/image-id")"
# Binary-only downloads with original lock hashes; no dependency resolution
# outside the existing hash-pinned dependency set.
docker run --rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  -e HOME=/tmp -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_NO_CACHE_DIR=1 \
  -v "$scratch/candidate:/candidate:rw" "$image" \
  python3.11 -m pip download --require-hashes --only-binary=:all: \
    -r /candidate/requirements.lock --dest /candidate/wheels
# Assemble preinstalled dependencies on the hosted runner. The verified
# target needs only the matching Python interpreter and runtime OS libraries.
# Keep the wheelhouse and pip/venv tooling outside the published payload.
docker run --rm -i --network none --user "$(id -u):$(id -g)" \
  --cap-drop ALL --security-opt no-new-privileges \
  -e HOME=/tmp -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_NO_CACHE_DIR=1 \
  -v "$scratch/candidate:/candidate:ro" -v "$scratch/install:/install:rw" \
  "$image" /bin/bash -se <<'INSTALL'
set -Eeuo pipefail
python3.11 -m venv /install/venv
py=/install/venv/bin/python
"$py" -m pip install --no-index --find-links=/candidate/wheels --require-hashes --only-binary=:all: --no-compile --target /install/deps -r /candidate/requirements.lock
PYTHONPATH=/install/deps "$py" -m pip check
INSTALL
# Omit generated console scripts whose shebangs point into the build venv.
# The target launches uvicorn via python -m, not an installed wrapper.
mkdir "$scratch/install/payload"
cp -a "$scratch/candidate/app" "$scratch/candidate/scripts" "$scratch/candidate/requirements.lock" "$scratch/candidate/pyproject.toml" "$scratch/install/payload/"
mv "$scratch/install/deps" "$scratch/install/payload/deps"
python3 - "$scratch/install/payload" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
for p in root.rglob("*"):
    if p.is_symlink() or not (p.is_file() or p.is_dir()):
        raise SystemExit(f"unexpected runtime file type: {p.relative_to(root)}")
    if p.name.startswith(".env") or p.name in {".npmrc", ".git", ".venv"}:
        raise SystemExit(f"unexpected runtime file: {p.relative_to(root)}")
PY
tar --exclude=deps/bin -C "$scratch/install/payload" -czf "$out/ai-runtime.tar.gz" app scripts requirements.lock pyproject.toml deps
# Test the actual published archive after relocation. No pip, wheelhouse,
# build venv or source checkout is mounted in this verification container.
tar --no-same-owner -xzf "$out/ai-runtime.tar.gz" -C "$scratch/relocated"
{
  printf 'Base: %s\nImage: %s\n' "$base" "$image"
  docker run --rm -i --network none --user "$(id -u):$(id -g)" \
    --cap-drop ALL --security-opt no-new-privileges \
    -e HOME=/tmp -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_NO_CACHE_DIR=1 \
    -e PYTHONDONTWRITEBYTECODE=1 -e AI_SIGNAL_MODE=paper -e AI_SCHEDULER_ENABLED=false \
    -v "$scratch/relocated:/relocated:ro" \
    "$image" /bin/bash -se <<'VERIFY'
set -Eeuo pipefail
test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.34"
test "$(uname -m)" = x86_64
python3.11 --version
py="$(command -v python3.11)"
cd /relocated
unset PYTHONHOME
export PYTHONPATH=/relocated/deps
export PYTHONNOUSERSITE=1
test ! -e deps/bin
test ! -e wheels
test ! -e /install
# -S prevents host site-packages or .pth processing from satisfying imports.
"$py" -S - <<'PY'
import importlib.metadata as metadata
import re
import sys
from pathlib import Path
import numpy, pandas, pyarrow, sklearn, xgboost, uvicorn
root = Path("/relocated/deps").resolve()
for module in (numpy, pandas, pyarrow, sklearn, xgboost, uvicorn):
    assert Path(module.__file__).resolve().is_relative_to(root), module.__name__
expected = {}
for line in Path("requirements.lock").read_text().splitlines():
    match = re.match(r"^([A-Za-z0-9_.-]+)==([^ ;\\\\]+)", line)
    if match:
        expected[re.sub(r"[-_.]+", "-", match[1]).lower()] = match[2]
actual = {
    re.sub(r"[-_.]+", "-", d.metadata["Name"]).lower(): d.version
    for d in metadata.distributions(path=[str(root)])
}
assert expected and actual == expected, "dependency inventory differs from lock"
assert not any("site-packages" in p for p in sys.path), sys.path
print("Native imports PASS")
print("Relocated preinstalled dependency inventory PASS")
PY
# Import the scorer and validate its CLI in the installed runtime only.
# No model loading, database reads or worker execution.
"$py" -S -m scripts.research_forming_candle_forward_score --help >/dev/null
echo 'Offline research scorer import PASS'
"$py" -S -m uvicorn app.main:app --host 127.0.0.1 --port 39053 >/tmp/ai-smoke.log 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
if ! "$py" -S - <<'PY'
import json, time, urllib.request
for _ in range(45):
    try:
        with urllib.request.urlopen("http://127.0.0.1:39053/api/v1/health", timeout=2) as r:
            d = json.load(r)
        assert d["status"] == "ok"
        assert d["signal_mode"] == "paper"
        assert d["scheduler_enabled"] is False
        print("Offline AI health PASS")
        break
    except (OSError, ValueError):
        time.sleep(1)
else:
    raise SystemExit("AI health did not become ready")
PY
then
    cat /tmp/ai-smoke.log >&2
    exit 1
fi
VERIFY
} > "$out/TARGET_ABI_SMOKE" 2>&1 || { cat "$out/TARGET_ABI_SMOKE" >&2; exit 1; }
cat "$out/TARGET_ABI_SMOKE"
printf '%s\n' "$sha" > "$out/SOURCE_SHA"
printf '%s\n' 'preinstalled-ai-runtime-candidate-no-models-no-production-certification' > "$out/STATUS"
(
  cd "$out"
  sha256sum ai-runtime.tar.gz SOURCE_SHA STATUS TARGET_ABI_SMOKE > SHA256SUMS
  sha256sum -c SHA256SUMS
)
