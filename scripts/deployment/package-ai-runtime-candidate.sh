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
mkdir "$scratch/candidate" "$scratch/image" "$scratch/install"
# git archive confines payload to tracked runtime source and dependency contract.
git archive "$sha" services/ai-engine/app services/ai-engine/requirements.lock services/ai-engine/pyproject.toml |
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
docker pull docker.io/library/almalinux:9
base="$(docker image inspect --format '{{index .RepoDigests 0}}' docker.io/library/almalinux:9)"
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
# Install and run from a separate environment without external network.
# The app source and downloaded dependencies are mounted read-only.
{
  printf 'Base: %s\nImage: %s\n' "$base" "$image"
  docker run --rm -i --network none --user "$(id -u):$(id -g)" \
    --cap-drop ALL --security-opt no-new-privileges \
    -e HOME=/tmp -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_NO_CACHE_DIR=1 \
    -e PYTHONDONTWRITEBYTECODE=1 -e AI_SIGNAL_MODE=paper -e AI_SCHEDULER_ENABLED=false \
    -v "$scratch/candidate:/candidate:ro" -v "$scratch/install:/install:rw" \
    "$image" /bin/bash -se <<'VERIFY'
set -Eeuo pipefail
test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.34"
test "$(uname -m)" = x86_64
python3.11 --version
python3.11 -m venv /install/venv
py=/install/venv/bin/python
"$py" -m pip install --no-index --find-links=/candidate/wheels --require-hashes --only-binary=:all: -r /candidate/requirements.lock
"$py" -m pip check
cd /candidate
"$py" -c 'import numpy, pandas, pyarrow, sklearn, xgboost; print("Native imports PASS")'
"$py" -m uvicorn app.main:app --host 127.0.0.1 --port 39053 >/tmp/ai-smoke.log 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
if ! "$py" - <<'PY'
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
# Avoid recompressing already-compressed wheel payloads.
tar -C "$scratch/candidate" -cf "$out/ai-runtime.tar" app requirements.lock pyproject.toml wheels
printf '%s\n' "$sha" > "$out/SOURCE_SHA"
printf '%s\n' 'offline-ai-runtime-candidate-no-models-no-production-certification' > "$out/STATUS"
(
  cd "$out"
  sha256sum ai-runtime.tar SOURCE_SHA STATUS TARGET_ABI_SMOKE > SHA256SUMS
  sha256sum -c SHA256SUMS
)
