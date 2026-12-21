#!/usr/bin/env bash
# Only on disposable hosted CI. No production connections, database URLs,
# credentials, broker accounts, or service start. All DB state is synthetic.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
[[ "$#" == 4 && "$1" =~ ^[0-9a-f]{40}$ && -n "${RUNNER_TEMP:-}" ]] || exit 2
sha="$1"; artifact="$2"; manifest="$3"; evidence="$4"
test "$(git rev-parse HEAD)" = "$sha"
# Optional exact legacy source rebuilt off-server; not an archive of the VPS.
legacy_sha="${PRIOR_LEGACY_SHA:-}"
prior_sha="${PRIOR_SHA:-}"
core_db=irexpro_candidate_restore
legacy_root="${PRIOR_LEGACY_ROOT:-}"
legacy_active=false
if [[ -n "$legacy_sha" || -n "$legacy_root" ]]; then
  [[ "$legacy_sha" =~ ^[0-9a-f]{40}$ && "$legacy_sha" != "$sha" ]]
  test -z "${PRIOR_SHA:-}"
  test "$legacy_root" = "$RUNNER_TEMP/irexpro-prior-source"
  test "$(realpath "$legacy_root")" = "$legacy_root"
  test "$(git -C "$legacy_root" rev-parse HEAD)" = "$legacy_sha"
  test -z "$(git -C "$legacy_root" status --porcelain --untracked-files=no)"
  # Legacy rollback contract: the deployed AI-engine source must be
  # byte-identical and every deployed migration must exist unchanged in the
  # candidate (append-only). Strict mode additionally requires a byte-
  # identical lockfile; the reviewed source-advancing mode allows an
  # intentional dependency divergence (security overrides). The mode is
  # pinned by the hosted-runtime workflow, never a per-run input.
  python3 scripts/deployment/verify-legacy-source-contract.py \
    --legacy-root "$legacy_root" --mode "${LEGACY_DRIFT_MODE:-strict}"
  test -f "$legacy_root/apps/api/dist/main.js"
  test -f "$legacy_root/apps/web/.next/BUILD_ID"
  test -f "$legacy_root/apps/admin/.next/BUILD_ID"
fi
test "$artifact" = "$RUNNER_TEMP/node-candidate"
test "$manifest" = "$RUNNER_TEMP/runtime-manifest.json"
test "$evidence" = "$RUNNER_TEMP/packaged-schema-evidence.txt"
test ! -e "$evidence"
# Bind to the exact already-verified API archive rather than building source.
python3 - "$sha" "$artifact/api.tar.gz" "$manifest" <<'PY'
import hashlib, json, sys
from pathlib import Path
sha, archive, manifest = sys.argv[1:]
record = json.loads(Path(manifest).read_text())
assert record["sourceSha"] == sha
assert record["status"] == "CANDIDATE_ONLY_NOT_DEPLOYABLE"
expected = record["components"]["node"]["api.tar.gz"]
path = Path(archive)
assert path.is_file() and not path.is_symlink()
assert path.stat().st_size == expected["bytes"]
with path.open("rb") as stream:
    assert hashlib.file_digest(stream, "sha256").hexdigest() == expected["sha256"]
PY
scratch="$(mktemp -d "$RUNNER_TEMP/irexpro-schema.XXXXXXXX")"
network=''
db=''
redis=''
api=''
ai=''
web=''
admin=''
cleanup() {
  for service in "$admin" "$web" "$ai"; do
    if [[ -n "$service" ]]; then docker rm -f -v "$service" >/dev/null 2>&1 || true; fi
  done
  if [[ -n "$api" ]]; then docker rm -f -v "$api" >/dev/null 2>&1 || true; fi
  if [[ -n "$redis" ]]; then docker rm -f -v "$redis" >/dev/null 2>&1 || true; fi
  if [[ -n "$db" ]]; then docker rm -f -v "$db" >/dev/null 2>&1 || true; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
release="$scratch/$sha"
python3 scripts/deployment/stage-runtime-candidate.py \
  --sha "$sha" --node "$artifact" --ai "$RUNNER_TEMP/ai-candidate" \
  --manifest "$manifest" --release "$release"
# Verify observation-only code in the actual extracted runtime, without
# invoking any worker main function or reading private files.
node scripts/deployment/bundle-observation-runtime.cjs verify "$release/api" "$sha"
# Verify the authenticated maintenance bundle in the same packaged layout:
# every maintenance script must resolve its dependencies from the packaged
# api's own node_modules (missing dependency fails closed here).
node scripts/deployment/bundle-maintenance-runtime.cjs verify "$release/api" "$sha"
# Validate the generated plan and consume its exact allowlisted argv tokens.
for service in api web admin ai; do
  python3 scripts/deployment/candidate-service-contract.py \
    --release "$release" --sha "$sha" --service "$service" > "$scratch/$service.argv"
done
mapfile -t api_argv < "$scratch/api.argv"
mapfile -t ai_argv < "$scratch/ai.argv"
mkdir "$scratch/ai-image"
# Pull known images before creating the isolated, no-egress network.
pg_image='postgres:16-bookworm@sha256:92620daddcd947f8d5ab5ba66e848702fe443d87fed30c4cea8e389fd78dfc55'
docker pull "$pg_image"
# Use exact bases from the verified hosted runtime rehearsal.
base_digest='docker.io/library/almalinux@sha256:02df05719ef287ebd0df0a1eedb9172a00bd70703aed7b25660e426b8e0d6047'
redis_digest='docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe'
docker pull "$base_digest"
docker pull "$redis_digest"
redis_image="$(docker image inspect --format '{{.Id}}' "$redis_digest")"
node_image="$(docker image inspect --format '{{.Id}}' "$base_digest")"
node_bin="$(realpath "$(command -v node)")"
test -n "$base_digest"
printf 'FROM %s\nRUN dnf -y install python3.11 libgomp && dnf clean all\n' "$base_digest" > "$scratch/ai-image/Dockerfile"
docker build --iidfile "$scratch/ai-image-id" "$scratch/ai-image"
ai_image="$(cat "$scratch/ai-image-id")"
network="$(docker network create --internal "irexpro-ci-schema-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}")"
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PASSWORD
export DB_PASSWORD="$POSTGRES_PASSWORD"
db="$(docker run -d --network "$network" --network-alias disposable-db \
  -e POSTGRES_PASSWORD -e POSTGRES_DB=irexpro_candidate_schema "$pg_image")"
for _ in $(seq 1 45); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d irexpro_candidate_schema >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d irexpro_candidate_schema
docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_schema -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"'
# Execute the packaged DataSource and its compiled migration modules, not a TS mirror.
run_migrations() {
  local db_name="$1" operation="$2"
  local api_mount="$release/api:/candidate:ro" api_cwd=/candidate
  if [[ "$legacy_active" == true ]]; then
    api_mount="$legacy_root:/legacy:ro"; api_cwd=/legacy/apps/api
  fi
  docker run --rm -i --network "$network" --cap-drop ALL \
    --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -v "$api_mount" -v "$node_bin:/usr/local/bin/node:ro" \
    -v "$(realpath scripts/deployment/migration-ledger-contract.cjs):/migration-ledger-contract.cjs:ro" \
    -w "$api_cwd" -e HOME=/tmp -e DB_HOST=disposable-db -e DB_PORT=5432 \
    -e DB_USER=postgres -e DB_PASSWORD -e DB_NAME="$db_name" -e DB_SSL=false \
    -e DB_LOGGING=false -e OPERATION="$operation" -e LEGACY_REHEARSAL_SHA="$legacy_sha" \
    -e PACKAGED_PRIOR_SHA="$prior_sha" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const { AppDataSource: ds } = require('./dist/database/data-source.js');
(async () => {
  assert.equal(process.versions.node.split('.')[0], '22');
  assert.equal(ds.options.database, process.env.DB_NAME);
  assert.equal(ds.options.host, 'disposable-db');
  assert.equal(ds.options.synchronize, false);
  await ds.initialize();
  try {
    const { migrationInventory, assertLedger, planUpgrade, planLegacyRehearsalUpgrade, assertLegacyRehearsalRollbackLedger } = require('/migration-ledger-contract.cjs');
    assert.ok(ds.migrations.length >= 20, 'complete migration chain expected');
    const inventory = migrationInventory(ds.migrations);
    const readLedger = () => ds.query('SELECT timestamp::text, name FROM migrations ORDER BY timestamp, name');
    const operation = process.env.OPERATION;
    assert.ok(['install', 'verify', 'upgrade', 'verify-predecessor', 'upgrade-packaged', 'verify-packaged-predecessor'].includes(operation));
    if (operation === 'install') {
      const applied = await ds.runMigrations({ transaction: 'each' });
      assert.deepEqual(migrationInventory(applied), inventory, 'fresh install must apply complete inventory');
    } else if (operation === 'upgrade') {
      assert.match(process.env.LEGACY_REHEARSAL_SHA || '', /^[0-9a-f]{40}$/);
      const pending = planLegacyRehearsalUpgrade(inventory, await readLedger());
      console.log('LEGACY_REHEARSAL_PENDING=' + JSON.stringify(pending));
      const applied = await ds.runMigrations({ transaction: 'each' });
      assert.deepEqual(migrationInventory(applied), pending, 'upgrade must apply exactly the appended migrations');
    } else if (operation === 'upgrade-packaged') {
      assert.match(process.env.PACKAGED_PRIOR_SHA || '', /^[0-9a-f]{40}$/);
      const pending = planUpgrade(inventory, await readLedger());
      console.log('PACKAGED_REHEARSAL_PENDING=' + JSON.stringify(pending));
      const applied = await ds.runMigrations({ transaction: 'each' });
      assert.deepEqual(migrationInventory(applied), pending, 'upgrade must apply exactly the appended migrations');
    }
    assert.equal(await ds.showMigrations(), false, 'unexpected pending migrations');
    const rows = await readLedger();
    if (operation === 'verify-predecessor') {
      assert.match(process.env.LEGACY_REHEARSAL_SHA || '', /^[0-9a-f]{40}$/);
      assertLegacyRehearsalRollbackLedger(inventory, rows);
    } else if (operation === 'verify-packaged-predecessor') {
      assert.match(process.env.PACKAGED_PRIOR_SHA || '', /^[0-9a-f]{40}$/);
      assertLedger(inventory, rows, true);
    } else {
      assertLedger(inventory, rows);
    }
    const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    console.log('PACKAGED_MIGRATIONS=' + rows.length + ':' + hash);
  } finally {
    await ds.destroy();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
}
if [[ -n "$legacy_sha" ]]; then legacy_active=true; fi
run_migrations irexpro_candidate_schema install | tee "$scratch/install.log"
# Keep the predecessor active until its restored schema and services are verified.
# Add a small independent fixture to prove restored row integrity as well as schema.
docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_schema -c 'CREATE TABLE public.ci_runtime_restore_probe(id integer PRIMARY KEY, amount integer NOT NULL CHECK(amount > 0)); INSERT INTO public.ci_runtime_restore_probe VALUES (1, 125), (2, 375);'
docker exec "$db" pg_dump -U postgres -d irexpro_candidate_schema --format=custom --no-owner --no-privileges > "$scratch/schema.dump"
test -s "$scratch/schema.dump"
docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE irexpro_candidate_restore'
docker exec -i "$db" pg_restore -U postgres -d irexpro_candidate_restore --no-owner --no-privileges --exit-on-error < "$scratch/schema.dump"
run_migrations irexpro_candidate_restore verify | tee "$scratch/restore.log"
source_state="$(grep '^PACKAGED_MIGRATIONS=' "$scratch/install.log")"
restored_state="$(grep '^PACKAGED_MIGRATIONS=' "$scratch/restore.log")"
test "$source_state" = "$restored_state"
test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_restore -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
# Boot the actual packaged API against the restored synthetic database.
# All integrations stay unconfigured or explicitly disabled. No published
# ports, production environment, broker credentials, or external network.
redis="$(docker run -d --network "$network" --network-alias disposable-redis "$redis_image" redis-server --save '' --appendonly no)"
for _ in $(seq 1 30); do
  if [[ "$(docker exec "$redis" redis-cli ping 2>/dev/null || true)" == PONG ]]; then break; fi
  sleep 1
done
test "$(docker exec "$redis" redis-cli ping)" = PONG
JWT_SECRET="$(openssl rand -hex 32)"
COOKIE_SECRET="$(openssl rand -hex 32)"
MFA_ENCRYPTION_KEY="$(openssl rand -hex 16)"
AUTH_VERIFICATION_PEPPER="$(openssl rand -hex 32)"
BROKER_ENCRYPTION_KEY="$(openssl rand -hex 16)"
NESTJS_INTERNAL_API_KEY="$(openssl rand -hex 32)"
export JWT_SECRET COOKIE_SECRET MFA_ENCRYPTION_KEY AUTH_VERIFICATION_PEPPER BROKER_ENCRYPTION_KEY NESTJS_INTERNAL_API_KEY
start_core() {
local api_mount="$release/api:/candidate:ro" api_cwd=/candidate
local -a launch_api=("${api_argv[@]}")
if [[ "$legacy_active" == true ]]; then
  api_mount="$legacy_root:/legacy:ro"; api_cwd=/legacy/apps/api
  launch_api=(node dist/main.js)
fi
api="$(docker run -d --network "$network" --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$api_mount" -v "$node_bin:/usr/local/bin/node:ro" \
  -w "$api_cwd" -e HOME=/tmp -e NODE_ENV=production \
  -e APP_HOST=127.0.0.1 -e APP_PORT=19054 -e API_PREFIX=api/v1 \
  -e DB_HOST=disposable-db -e DB_PORT=5432 -e DB_USER=postgres \
  -e DB_PASSWORD -e DB_NAME="$core_db" -e DB_SSL=false \
  -e DB_SYNCHRONIZE=false -e DB_LOGGING=false \
  -e REDIS_HOST=disposable-redis -e REDIS_PORT=6379 \
  -e JWT_SECRET -e COOKIE_SECRET -e MFA_ENCRYPTION_KEY \
  -e AUTH_VERIFICATION_PEPPER -e BROKER_ENCRYPTION_KEY \
  -e SWAGGER_ENABLED=false -e IREXPRO_ALLOW_LIVE_CERTIFICATION=false \
  -e HOSTED_MT5_ENABLED=false -e EXTERNAL_SIGNAL_PROVIDER_ENABLED=false \
  -e TRADINGVIEW_WEBHOOK_ENABLED=false -e VPS_FOREX_SCANNER_ENABLED=false \
  -e M1_TACTICAL_CTRADER_COLLECTION_ENABLED=false \
  -e TWELVEDATA_FAST_MARK_STREAM_ENABLED=false -e FAST_MARK_STREAM_FAILOVER_ENABLED=false \
  -e MULTIMODEL_BROKER_EXPERT_ENABLED=false -e BROKER_PARITY_V7_ENABLED=false \
  -e BROKER_PARITY_V7_SIGNAL_EXECUTION_ENABLED=false -e V8_DEDICATED_PAPER_ENABLED=false \
  -e AI_ENGINE_SCHEDULER_ENABLED=false -e PAYSTACK_ENABLED=false -e STRIPE_ENABLED=false \
  -e NESTJS_INTERNAL_API_KEY -e AI_ENGINE_BASE_URL=http://127.0.0.1:19053/api/v1 \
  "$node_image" /bin/bash -ec '
    # Nest opens outbound PostgreSQL/Redis sockets before binding HTTP.
    # Never use ephemeral-range ports for the shared rehearsal namespace.
    read -r low high < /proc/sys/net/ipv4/ip_local_port_range
    for port in 19051 19052 19053 19054; do
      if (( port >= low && port <= high )); then
        echo "Unsafe rehearsal port overlaps ephemeral range" >&2
        exit 1
      fi
    done
    exec "$@"
  ' -- "${launch_api[@]}")"
if ! docker exec -i "$api" node - <<'NODE'
const assert = require('node:assert/strict');
(async () => {
  const origin = 'http://127.0.0.1:19054/api/v1';
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const response = await fetch(origin + '/health/ready', { signal: AbortSignal.timeout(2000) });
      ready = response.status === 200 && (await response.json()).status === 'ready';
      if (ready) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(ready, 'packaged API did not become ready');
  const live = await fetch(origin + '/health/live', { signal: AbortSignal.timeout(2000) });
  assert.equal(live.status, 200);
  assert.equal((await live.json()).status, 'alive');
  const protectedRoute = await fetch(origin + '/trading/sessions/active', { signal: AbortSignal.timeout(2000) });
  assert.equal(protectedRoute.status, 401);
  await protectedRoute.body?.cancel();
  console.log('Packaged API startup, readiness, and protected route PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
then
  docker logs --tail 60 "$api" >&2
  exit 1
fi
# Start all four exact-revision packages at the same time. Sharing the API's
# isolated network namespace preserves localhost service addressing; nothing
# is published on the host. Extracted payloads contain no live configuration.
ai="$(docker run -d --network "container:$api" --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$release/ai:/candidate:ro" -w /candidate \
  -e HOME=/tmp -e PYTHONDONTWRITEBYTECODE=1 -e PYTHONNOUSERSITE=1 \
  -e PYTHONPATH=/candidate/deps -e AI_ENGINE_ENV=production \
  -e AI_SIGNAL_MODE=paper -e AI_SCHEDULER_ENABLED=false -e AI_ALLOW_MOCK_MARKET_DATA=false \
  -e REDIS_HOST=disposable-redis -e REDIS_PORT=6379 -e REDIS_PASSWORD= \
  -e NESTJS_INTERNAL_API_KEY -e NESTJS_API_BASE_URL=http://127.0.0.1:19054/api/v1 \
  "$ai_image" "${ai_argv[@]}" --host 127.0.0.1 --port 19053)"
start_frontend() {
  local component="$1" port="$2"
  local -a argv
  local mount="$release/$component:/candidate:rw" cwd="/candidate/apps/$component"
  mapfile -t argv < "$scratch/$component.argv"
  if [[ "$legacy_active" == true ]]; then
    mount="$legacy_root:/legacy:rw"; cwd="/legacy/apps/$component"
    argv=(node node_modules/next/dist/bin/next start -p "$port" -H 127.0.0.1)
  fi
  docker run -d --network "container:$api" --cap-drop ALL \
    --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -v "$mount" -v "$node_bin:/usr/local/bin/node:ro" \
    -w "$cwd" -e HOME=/tmp -e NODE_ENV=production \
    -e HOSTNAME=127.0.0.1 -e PORT="$port" -e NEXT_TELEMETRY_DISABLED=1 \
    "$node_image" "${argv[@]}"
}
web="$(start_frontend web 19051)"
admin="$(start_frontend admin 19052)"
}
stop_core() {
  # Only IDs created by this disposable rehearsal, never host processes.
  for service in "$admin" "$web" "$ai" "$api"; do
    test -n "$service"
    docker rm -f -v "$service" >/dev/null
  done
  admin=''; web=''; ai=''; api=''
}
verify_core_services() {
if ! docker exec -i "$api" node - <<'NODE'
const assert = require('node:assert/strict');
async function waitFor(url, validate) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      if (await validate(response)) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('unavailable packaged endpoint ' + url);
}
(async () => {
  await Promise.all([
    waitFor('http://127.0.0.1:19053/api/v1/health', async r => {
      if (r.status !== 200) return false;
      const state = await r.json();
      return state.status === 'ok' && state.signal_mode === 'paper' && state.scheduler_enabled === false;
    }),
    waitFor('http://127.0.0.1:19051/login', async r => {
      await r.body?.cancel();
      return r.status === 200;
    }),
    waitFor('http://127.0.0.1:19052/', async r => {
      await r.body?.cancel();
      return [200, 307, 308].includes(r.status);
    }),
  ]);
  const api = await fetch('http://127.0.0.1:19054/api/v1/health/ready', { signal: AbortSignal.timeout(2000) });
  assert.equal(api.status, 200);
  assert.equal((await api.json()).status, 'ready');
  console.log('All four packaged services concurrently healthy in isolated network');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
then
  for service in "$ai" "$web" "$admin"; do docker logs --tail 40 "$service" >&2; done
  exit 1
fi
for service in "$api" "$ai" "$web" "$admin"; do
  test "$(docker inspect --format '{{.State.Running}}' "$service")" = true
done
}
# For the exact deployed legacy-source fixture, boot the rebuilt predecessor
# first against its own restored schema. AI source is identical; dependency
# differences are verified by the pinned source-advancing contract.
if [[ -n "$legacy_sha" ]]; then
  legacy_active=true
  run_migrations irexpro_candidate_restore verify | tee "$scratch/legacy-before.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/legacy-before.log")" = "$source_state"
  start_core
  verify_core_services
  stop_core
  run_migrations irexpro_candidate_restore verify | tee "$scratch/legacy-preupgrade.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/legacy-preupgrade.log")" = "$source_state"
  legacy_active=false
  # Apply the exact candidate suffix to the restored predecessor, not the live DB.
  legacy_state="$source_state"
  run_migrations irexpro_candidate_restore upgrade | tee "$scratch/upgrade.log"
  source_state="$(grep '^PACKAGED_MIGRATIONS=' "$scratch/upgrade.log")"
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE irexpro_candidate_fresh'
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_fresh -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"'
  run_migrations irexpro_candidate_fresh install | tee "$scratch/fresh.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/fresh.log")" = "$source_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_restore -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  docker exec "$db" pg_dump -U postgres -d irexpro_candidate_restore --format=custom --no-owner --no-privileges > "$scratch/upgraded.dump"
  test -s "$scratch/upgraded.dump"
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE irexpro_candidate_upgraded_restore'
  docker exec -i "$db" pg_restore -U postgres -d irexpro_candidate_upgraded_restore --no-owner --no-privileges --exit-on-error < "$scratch/upgraded.dump"
  run_migrations irexpro_candidate_upgraded_restore verify | tee "$scratch/upgraded-restore.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/upgraded-restore.log")" = "$source_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_upgraded_restore -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
fi
start_core
verify_core_services
# Rehearse process recovery only inside the disposable hosted network. No
# production supervisor or API restart is implied by this check.
for service in "$ai" "$web" "$admin"; do
  docker restart -t 15 "$service" >/dev/null
  verify_core_services
done
# Rehearse an actual previous package against the same restored synthetic
# database. The pinned PR baseline is deliberately not a production release.
if [[ -n "$legacy_sha" ]]; then
  # Deliberate failure in the candidate's isolated frontend. Restore
  # exact legacy-source launch contracts against the SAME synthetic DB.
  docker stop --time 15 "$web" >/dev/null
  test "$(docker inspect --format '{{.State.Running}}' "$web")" = false
  stop_core
  legacy_active=true
  start_core
  verify_core_services
  run_migrations irexpro_candidate_restore verify-predecessor | tee "$scratch/legacy-rollback.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/legacy-rollback.log")" = "$source_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_restore -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  stop_core
  legacy_active=false
  run_migrations irexpro_candidate_restore verify | tee "$scratch/candidate-return.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/candidate-return.log")" = "$source_state"
  start_core
  verify_core_services
fi
if [[ -n "$prior_sha" ]]; then
  [[ "$prior_sha" =~ ^[0-9a-f]{40}$ && "$prior_sha" != "$sha" ]]
  candidate_release="$release"
  prior_release="$scratch/$prior_sha"
  python3 scripts/deployment/stage-runtime-candidate.py \
    --sha "$prior_sha" --node "$RUNNER_TEMP/prior-node" --ai "$RUNNER_TEMP/prior-ai" \
    --manifest "$RUNNER_TEMP/prior-manifest/runtime-manifest.json" --release "$prior_release"
  # Every predecessor migration must exist byte-for-byte in timestamp order;
  # only a strictly later, append-only suffix is permitted.
  python3 scripts/deployment/verify-packaged-migration-prefix.py "$prior_release" "$candidate_release"
  for service in api web admin ai; do
    python3 scripts/deployment/candidate-service-contract.py \
      --release "$prior_release" --sha "$prior_sha" --service "$service" > "$scratch/prior-$service.argv"
    cmp "$scratch/$service.argv" "$scratch/prior-$service.argv"
  done
  # Rehearse the actual migration from the authenticated predecessor package,
  # not simply a candidate database already installed from scratch.
  stop_core
  release="$prior_release"
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE irexpro_candidate_prior'
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_prior -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"'
  run_migrations irexpro_candidate_prior install | tee "$scratch/prior-install.log"
  prior_state="$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-install.log")"
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d irexpro_candidate_prior -c 'CREATE TABLE public.ci_runtime_restore_probe(id integer PRIMARY KEY, amount integer NOT NULL CHECK(amount > 0)); INSERT INTO public.ci_runtime_restore_probe VALUES (1, 125), (2, 375);'
  docker exec "$db" pg_dump -U postgres -d irexpro_candidate_prior --format=custom --no-owner --no-privileges > "$scratch/prior.dump"
  test -s "$scratch/prior.dump"
  core_db=irexpro_candidate_prior_upgrade
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c "CREATE DATABASE $core_db"
  docker exec -i "$db" pg_restore -U postgres -d "$core_db" --no-owner --no-privileges --exit-on-error < "$scratch/prior.dump"
  run_migrations "$core_db" verify | tee "$scratch/prior-verify.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-verify.log")" = "$prior_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d "$core_db" -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  ln -s "$prior_sha" "$scratch/current"
  test "$(realpath "$scratch/current")" = "$prior_release"
  start_core
  verify_core_services
  stop_core
  run_migrations "$core_db" verify | tee "$scratch/prior-preupgrade.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-preupgrade.log")" = "$prior_state"
  release="$candidate_release"
  run_migrations "$core_db" upgrade-packaged | tee "$scratch/prior-upgrade.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-upgrade.log")" = "$source_state"
  # Compare equivalent restored schemas, not raw fresh-vs-restored DDL:
  # PostgreSQL reparses casts on restore (e.g. varchar[]::text[] becomes
  # per-element casts). Both databases have undergone one logical restore.
  # Keep an exact DDL diff, ignoring only randomized pg_dump guard tokens.
  for name in irexpro_candidate_restore "$core_db"; do
    docker exec "$db" pg_dump -U postgres -d "$name" --schema-only --no-owner --no-privileges |
      sed '/^\\restrict /d; /^\\unrestrict /d' > "$scratch/$name.schema.sql"
    test -s "$scratch/$name.schema.sql"
  done
  diff -u "$scratch/irexpro_candidate_restore.schema.sql" "$scratch/$core_db.schema.sql"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d "$core_db" -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  # The candidate can be ahead of the predecessor while runtime rollback retains
  # additive evidence. Work exclusively in the disposable PostgreSQL container.
  daily_loss_suffix=0
  if grep -q 'CreateDailyLossProtectionDecisions1796280000000' "$scratch/prior-upgrade.log"; then
    daily_loss_suffix=1
    docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres -d "$core_db" <<'SQL'
INSERT INTO trading.daily_loss_protection_requests
  (user_id, request_id, broker_connection_id, logical_account_key, account_currency, action)
VALUES
  ('00000000-0000-4000-8000-000000000001','ci-packaged-rollback-probe',
   '00000000-0000-4000-8000-000000000002','ci-synthetic','USD','KEEP_PROTECTION');
INSERT INTO trading.daily_loss_protection_decisions
  (user_id, broker_connection_id, logical_account_key, account_currency, account_type,
   risk_period_date, action, request_id, protection_state, recorded_loss_usd, remaining_wait_seconds)
VALUES
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002',
   'ci-synthetic','USD','DEMO','2026-12-01','KEEP_PROTECTION','ci-packaged-rollback-probe','ACTIVE',12.34,120);
SQL
    # Compare DDL and seeded rows after restore plus predecessor boot. Strip
    # only pg_dump's random restrict tokens; this fixture omits production ACLs.
    dump_daily_loss_probe() {
      docker exec "$db" pg_dump -U postgres -d "$core_db" --no-owner --no-privileges \
        --table=trading.daily_loss_protection_decisions --table=trading.daily_loss_protection_requests | \
        sed '/^\\restrict /d; /^\\unrestrict /d'
    }
    dump_daily_loss_probe > "$scratch/daily-loss-before-rollback.sql"
  fi
  docker exec "$db" pg_dump -U postgres -d "$core_db" --format=custom --no-owner --no-privileges > "$scratch/prior-upgraded.dump"
  test -s "$scratch/prior-upgraded.dump"
  core_db=irexpro_candidate_prior_upgraded_restore
  docker exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c "CREATE DATABASE $core_db"
  docker exec -i "$db" pg_restore -U postgres -d "$core_db" --no-owner --no-privileges --exit-on-error < "$scratch/prior-upgraded.dump"
  run_migrations "$core_db" verify | tee "$scratch/prior-upgraded-restore.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-upgraded-restore.log")" = "$source_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d "$core_db" -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  # Atomic pointer change in the disposable fixture, then launch the candidate.
  ln -s "$sha" "$scratch/.next-runtime"
  mv -T "$scratch/.next-runtime" "$scratch/current"
  release="$(realpath "$scratch/current")"
  test "$release" = "$candidate_release"
  start_core
  verify_core_services
  # Deliberately fail one frontend in this isolated fixture to exercise rollback.
  docker stop --time 15 "$web" >/dev/null
  test "$(docker inspect --format '{{.State.Running}}' "$web")" = false
  docker exec "$api" node -e 'fetch("http://127.0.0.1:19051/login",{signal:AbortSignal.timeout(2000)}).then(r=>{if(r.status===200)process.exitCode=1;}).catch(()=>{})'
  test "$(realpath "$scratch/current")" = "$candidate_release"
  stop_core
  ln -s "$prior_sha" "$scratch/.next-runtime"
  mv -T "$scratch/.next-runtime" "$scratch/current"
  release="$(realpath "$scratch/current")"
  test "$release" = "$prior_release"
  start_core
  verify_core_services
  run_migrations "$core_db" verify-packaged-predecessor | tee "$scratch/prior-restored.log"
  test "$(grep '^PACKAGED_MIGRATIONS=' "$scratch/prior-restored.log")" = "$source_state"
  test "$(docker exec "$db" psql -At -v ON_ERROR_STOP=1 -U postgres -d "$core_db" -c 'SELECT count(*) || chr(58) || sum(amount) FROM public.ci_runtime_restore_probe')" = '2:500'
  if [[ "$daily_loss_suffix" == 1 ]]; then
    dump_daily_loss_probe > "$scratch/daily-loss-after-rollback.sql"
    diff -u "$scratch/daily-loss-before-rollback.sql" "$scratch/daily-loss-after-rollback.sql"
    echo 'Daily-loss schema and seeded ledger rows survived predecessor runtime rollback'
  fi
  echo 'Previous packaged revision restored and all four services healthy; synthetic data preserved'
fi
{
  printf 'source_sha=%s\n' "$sha"
  if [[ -n "$legacy_sha" ]]; then
    printf 'legacy_source_sha=%s\n' "$legacy_sha"
    printf 'legacy_contract_mode=%s\n' "${LEGACY_DRIFT_MODE:-strict}"
    printf 'legacy_preupgrade_%s\n' "$legacy_state"
    printf '%s\n' 'legacy_schema_upgrade=PASS' 'legacy_upgrade_matches_fresh_install=PASS' 'legacy_upgraded_backup_restore=PASS'
    printf 'legacy_upgraded_backup_sha256=%s\n' "$(sha256sum "$scratch/upgraded.dump" | awk '{print $1}')"
    printf '%s\n' 'legacy_source_rebuilt_rollback=PASS' 'legacy_source_schema_fixture=PASS' 'legacy_ai_reuses_unchanged_candidate_package=true' 'actual_production_backup_restored=false' 'legacy_ai_engine_identical=PASS' 'legacy_migration_prefix_contract=PASS'
  fi
  if [[ -n "$prior_sha" ]]; then
    printf 'prior_source_sha=%s\n' "$prior_sha"
    printf '%s\n' 'prior_runtime_rollback=PASS' 'prior_compiled_migration_prefix=PASS'
    printf 'prior_preupgrade_%s\n' "$prior_state"
    printf '%s\n' 'prior_schema_upgrade=PASS' 'prior_upgrade_matches_fresh_install=PASS' 'prior_upgraded_backup_restore=PASS'
    printf 'prior_upgraded_backup_sha256=%s\n' "$(sha256sum "$scratch/prior-upgraded.dump" | awk '{print $1}')"
  fi
  printf '%s\n' 'launch_contract=PASS' 'auxiliary_core_restart_rehearsal=PASS' 'observation_runtime_static_closure=PASS'
  printf '%s\n' 'clean_candidate_layout=PASS' 'concurrent_core_services=PASS' 'ai_paper_scheduler_disabled=PASS' 'web_login=PASS' 'admin_route=PASS'
  printf 'redis_image_digest=%s\n' "$redis_digest"
  printf '%s\n' 'packaged_api_startup=PASS' 'api_dependency_readiness=PASS' 'protected_route_unauthenticated=401'
  printf '%s\n' "$source_state"
  printf 'backup_sha256=%s\n' "$(sha256sum "$scratch/schema.dump" | awk '{print $1}')"
  printf '%s\n' 'scope=disposable_packaged_schema_restore' 'network=internal_no_egress' 'broker_authority=NONE' 'result=PASS' 'not_a_production_release_or_rollback_certification=true'
} > "$evidence"
cat "$evidence"
