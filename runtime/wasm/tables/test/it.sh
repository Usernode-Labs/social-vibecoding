#!/usr/bin/env bash
# The table service against the real data service on a real Postgres, per
# major version (tables/tests/postgres.rs says what is checked): a Postgres
# container with the settings the platform's have, the data service built
# from this workspace, and the test run against both.
#
#   runtime/wasm/tables/test/it.sh                  # Postgres 17 and 18
#   PG_VERSIONS=18 TOOLCHAIN=+1.97.1 runtime/wasm/tables/test/it.sh
#
# Needs Docker and cargo. DSVC_BIN=<path> runs a data service built
# elsewhere. Containers are removed on exit.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
wasm=$(cd "$here/../.." && pwd)
versions=${PG_VERSIONS:-"17 18"}
toolchain=${TOOLCHAIN:-}
containers=()
cleanup() {
  for c in "${containers[@]:-}"; do
    [ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

# DSVC_BIN=<path> uses a data service built elsewhere.
if [ -z "${DSVC_BIN:-}" ]; then
  # shellcheck disable=SC2086
  cargo $toolchain build -q -p wasm-data --manifest-path "$wasm/Cargo.toml"
  DSVC_BIN="$wasm/target/debug/wasm-data"
fi
# shellcheck disable=SC2086
cargo $toolchain test -q -p wasm-tables --test postgres --no-run --manifest-path "$wasm/Cargo.toml"

status=0
for v in $versions; do
  name="tables-it-$v-$$"
  containers+=("$name")
  docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=check -p 127.0.0.1::5432 "postgres:$v" \
    -c max_locks_per_transaction=1024 >/dev/null
  port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
  for _ in $(seq 1 60); do
    if docker exec "$name" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  sleep 1
  echo "== postgres:$v ($(docker exec "$name" psql -U postgres -Atc 'SHOW server_version'))"
  # shellcheck disable=SC2086
  if ! TABLES_IT_PG_PORT="$port" TABLES_IT_PG_PASSWORD=check TABLES_IT_DSVC_BIN="$DSVC_BIN" \
    cargo $toolchain test -q -p wasm-tables --test postgres --manifest-path "$wasm/Cargo.toml" -- --nocapture; then
    status=1
    echo "   the data service's log: $wasm/target/tables-it-dsvc-$port.log"
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
done
exit $status
