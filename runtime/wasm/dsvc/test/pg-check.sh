#!/usr/bin/env bash
# The data service against a real Postgres, per major version: the new
# framework's scopes on a database made by hand as the platform will make it
# (roles, a table with policies, the revokes made as the superuser), and an
# old twin's answers compared byte for byte with the base commit's data
# service. See pg-check.js for what is checked.
#
#   runtime/wasm/dsvc/test/pg-check.sh                 # Postgres 17 and 18
#   PG_VERSIONS=18 TOOLCHAIN=+1.97.1 runtime/wasm/dsvc/test/pg-check.sh
#
# Needs Docker, node and cargo. OLD_BIN=<path> reuses a build of the base
# commit's data service (BASE, a73b2a504 by default); WORK=<dir> keeps the
# build of it between runs. Containers are removed on exit.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
wasm=$(cd "$here/../.." && pwd)
versions=${PG_VERSIONS:-"17 18"}
base=${BASE:-a73b2a504610d7356c613501136e83e16dfcf2a6}
toolchain=${TOOLCHAIN:-}
work=${WORK:-$(mktemp -d)}
mkdir -p "$work"
containers=()
cleanup() {
  for c in "${containers[@]:-}"; do
    [ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

# shellcheck disable=SC2086
cargo $toolchain build -q -p wasm-data --manifest-path "$wasm/Cargo.toml"
new_bin="$wasm/target/debug/wasm-data"

if [ -z "${OLD_BIN:-}" ]; then
  old="$work/base"
  if [ ! -x "$old/runtime/wasm/target/debug/wasm-data" ]; then
    rm -rf "$old" && mkdir -p "$old"
    top=$(git -C "$wasm" rev-parse --show-toplevel)
    git -C "$top" archive "$base" runtime/wasm/common runtime/wasm/dsvc runtime/wasm/Cargo.lock | tar -x -C "$old"
    # The base workspace without the runner, which the data service does not use.
    printf '[workspace]\nresolver = "2"\nmembers = ["common", "dsvc"]\n\n[workspace.package]\nedition = "2021"\nversion = "0.1.0"\nlicense = "UNLICENSED"\npublish = false\n' >"$old/runtime/wasm/Cargo.toml"
    # shellcheck disable=SC2086
    cargo $toolchain build -q -p wasm-data --manifest-path "$old/runtime/wasm/Cargo.toml"
  fi
  OLD_BIN="$old/runtime/wasm/target/debug/wasm-data"
fi

status=0
for v in $versions; do
  name="dsvc-pg-check-$v-$$"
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
  if ! PG_CONTAINER="$name" PG_PORT="$port" NEW_BIN="$new_bin" OLD_BIN="$OLD_BIN" node "$here/pg-check.js"; then
    status=1
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
done
exit $status
