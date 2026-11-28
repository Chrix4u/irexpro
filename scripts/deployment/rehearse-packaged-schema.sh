#!/usr/bin/env bash
# Only on disposable hosted CI. No production connections, database URLs,
# credentials, broker accounts, or service start. All DB state is synthetic.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
[[ "$#" == 4 && "$1" =~ ^[0-9a-f]{40}$ && -n "${RUNNER_TEMP:-}" ]] || exit 2
sha="$1"; artifact="$2"; manifest="$3"; evidence="$4"
test "$(git rev-parse HEAD)" = "$sha"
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
cleanup() {
  if [[ -n "$db" ]]; then docker rm -f -v "$db" >/dev/null 2>&1 || true; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
mkdir "$scratch/api"
tar --no-same-owner -xzf "$artifact/api.tar.gz" -C "$scratch/api"
# Pull known images before creating the isolated, no-egress network.
pg_image='postgres:16-bookworm@sha256:92620daddcd947f8d5ab5ba66e848702fe443d87fed30c4cea8e389fd78dfc55'
docker pull "$pg_image"
docker pull docker.io/library/almalinux:9
node_image="$(docker image inspect --format '{{.Id}}' docker.io/library/almalinux:9)"
node_bin="$(realpath "$(command -v node)")"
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
  docker run --rm -i --network "$network" --cap-drop ALL \
    --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -v "$scratch/api:/candidate:ro" -v "$node_bin:/usr/local/bin/node:ro" \
    -w /candidate -e HOME=/tmp -e DB_HOST=disposable-db -e DB_PORT=5432 \
    -e DB_USER=postgres -e DB_PASSWORD -e DB_NAME="$db_name" -e DB_SSL=false \
    -e DB_LOGGING=false -e OPERATION="$operation" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const { AppDataSource: ds } = require('./dist/database/data-source.js');
(async () => {
  assert.equal(process.versions.node.split('.')[0], '22');
  assert.equal(ds.options.database, process.env.DB_NAME);
  assert.equal(ds.options.host, 'disposable-db');
  assert.equal(ds.options.synchronize, false);
  await ds.initialize();
  try {
    assert.ok(ds.migrations.length >= 20, 'complete migration chain expected');
    if (process.env.OPERATION === 'install') {
      const applied = await ds.runMigrations({ transaction: 'each' });
      assert.equal(applied.length, ds.migrations.length);
    }
    assert.equal(await ds.showMigrations(), false, 'unexpected pending migrations');
    const rows = await ds.query('SELECT timestamp::text, name FROM migrations ORDER BY timestamp, name');
    assert.equal(rows.length, ds.migrations.length);
    const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    console.log('PACKAGED_MIGRATIONS=' + rows.length + ':' + hash);
  } finally {
    await ds.destroy();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
}
run_migrations irexpro_candidate_schema install | tee "$scratch/install.log"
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
{
  printf 'source_sha=%s\n' "$sha"
  printf '%s\n' "$source_state"
  printf 'backup_sha256=%s\n' "$(sha256sum "$scratch/schema.dump" | awk '{print $1}')"
  printf '%s\n' 'scope=disposable_packaged_schema_restore' 'network=internal_no_egress' 'broker_authority=NONE' 'result=PASS' 'not_a_production_release_or_rollback_certification=true'
} > "$evidence"
cat "$evidence"
