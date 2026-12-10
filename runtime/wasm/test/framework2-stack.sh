#!/usr/bin/env bash
# The new framework end to end on one Docker host (framework v2, step 2,
# build step 8: app-reviews/STEP2-BUILD-STEPS.md): the platform itself
# (server.js: the decision, /internal/declarations, releases and their
# machine), the app gate, the frontend server, the table service, the data
# service and a runner, all on production's side, wired with the env the
# platform's own manifests give them (src/services/kubernetes.js), in front
# of a throwaway Postgres. Then framework2-stack.js releases
# runtime/wasm/test/grocery-v2 (and the conformance project) through the
# platform's own path and checks lines 1 to 6.
#
#   framework2-stack.sh up          build what is missing, start everything, seed
#   framework2-stack.sh lines [N,…] run lines (default 1,2,3,5,6) on a stack that is up
#   framework2-stack.sh line4       line 4 on a stack of its own: the old
#                                   Grocery List starter behind the base
#                                   commit's platform and gate, then this tree's
#   framework2-stack.sh down        remove every container, volume and network
#
#   PG_IMAGE=postgres:18 ...        the database server (postgres:17 by default)
#   BASE_SRC=<dir>                  the base commit's tree, for line4
#
# What stands in for production, and what that leaves untested, is said
# where it is made below and in app-reviews/STEP2-STEP8-RESULTS.md:
#   - a merge is a commit pushed to a bare repository here, which the
#     platform's git reads through `url.insteadOf` (production reads its git
#     host), and the platform's own DeployRequested (merge-followups'
#     message, without GitHub or the proposal machine);
#   - the Ingress is framework2-ingress.js (the platform's asset paths to the
#     assets server, the rest to the gate), plain HTTP;
#   - the platform's AI proxy is framework2-ai.js at its address: the
#     runner's call reaches it as it reaches the platform, and it counts;
#   - Docker networks, no NetworkPolicy, no Kata.
#
# Keys and passwords are made fresh in $OUT (mode 700) and never printed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
WASM=$(dirname "$HERE")
ROOT=$(cd "$WASM/../.." && pwd)
P=f2s8
NET=$P-net
OUT=${F2_OUT:-$HOME/$P-out}
PG_IMAGE=${PG_IMAGE:-postgres:17}
NODE_IMAGE=${NODE_IMAGE:-node:22.23.4-alpine}
PLAYWRIGHT_IMAGE=${PLAYWRIGHT_IMAGE:-sbs-walker:latest}
DATA_IMAGE=${DATA_IMAGE:-$P-data:v2}
TABLES_IMAGE=${TABLES_IMAGE:-$P-tables:v2}
RUNNER_IMAGE=${RUNNER_IMAGE:-$P-runner:v2}
PLATFORM_IMAGE=${PLATFORM_IMAGE:-$P-platform:v2}
BASE_PLATFORM_IMAGE=${BASE_PLATFORM_IMAGE:-$P-platform:base}
DRIVER_IMAGE=${DRIVER_IMAGE:-$PLATFORM_IMAGE}
INGRESS_PORT=${INGRESS_PORT:-47800}
PLATFORM_PORT=${PLATFORM_PORT:-47801}
NS=social-apps
CONTAINERS=("$P-pg" "$P-kube" "$P-platform" "$P-assets" "$P-gate" "$P-ingress" "$P-ai" "$P-frontend" "$P-tables" "$P-data" "$P-runner" "$P-browser" "$P-old" "$P-oldp" "$P-driver")
APPS_DOMAIN=apps.homeroom.test
# The app hosts resolve to the ingress on the stack's network.
APP_HOSTS=(grocery-v2 conformance grocery-old grocery-oldp)

say() { printf '\n== %s\n' "$*" >&2; }

down() {
  docker rm -f -v "${CONTAINERS[@]}" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

# The platform's image, as Dockerfile.kubernetes's runtime stage makes it
# (npm ci --omit=dev, git, the schema generated), without the shell's
# frontend build: nothing here opens the platform's own pages.
platform_image() { # tag tree
  local tag=$1 tree=$2
  docker image inspect "$tag" >/dev/null 2>&1 && return 0
  say "building $tag from $tree"
  docker build -q -t "$tag" -f - "$tree" >/dev/null <<EOF
FROM $NODE_IMAGE
RUN apk add --no-cache git postgresql-client
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --loglevel=error
COPY . .
RUN node scripts/build-schema.js
CMD ["node", "server.js"]
EOF
}

images() {
  for spec in "$DATA_IMAGE Dockerfile.data" "$TABLES_IMAGE Dockerfile.tables" "$RUNNER_IMAGE Dockerfile.runner"; do
    set -- $spec
    docker image inspect "$1" >/dev/null 2>&1 || { say "building $1"; docker build -q -f "$WASM/$2" -t "$1" "$WASM" >/dev/null; }
  done
  platform_image "$PLATFORM_IMAGE" "$ROOT"
}

keys() {
  mkdir -p "$OUT"
  chmod 700 "$OUT"
  [ -f "$OUT/platform.env" ] || docker run --rm -v "$HERE:/test:ro" -v "$OUT:/out" -u "$(id -u):$(id -g)" -w /app "$PLATFORM_IMAGE" \
    node /test/framework2-stack.js keys /out
}

pg() {
  say "postgres ($PG_IMAGE)"
  # max_locks_per_transaction as the table service's own tests set it (a
  # release's schema step locks every table of the app at once).
  docker run -d --name "$P-pg" --network "$NET" --env-file "$OUT/pg.env" --shm-size 256m "$PG_IMAGE" \
    -c max_locks_per_transaction=1024 -c max_connections=300 \
    -c log_min_duration_statement=200 -c log_lock_waits=on -c deadlock_timeout=200ms >/dev/null
  for _ in $(seq 1 120); do docker exec "$P-pg" pg_isready -U postgres -q 2>/dev/null && break; sleep 0.5; done
  sleep 2
  docker exec "$P-pg" pg_isready -U postgres -q
  docker exec -i "$P-pg" psql -q -U postgres -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE DATABASE usernode;
SQL
}

# The platform (server.js), its asset server and its gate, from one image
# (production runs the gate and the assets server from the platform's image).
platform() { # image
  local image=$1
  say "platform ($image)"
  # A commit of the app's repository is read from a bare repository here:
  # git's insteadOf turns the GitHub address the platform asks for into it.
  # Its Kubernetes API is framework2-kube.js: the platform's boot checks and
  # loops read there and find nothing; nothing it asks for is made.
  docker inspect "$P-kube" >/dev/null 2>&1 || docker run -d --name "$P-kube" --network "$NET" -v "$HERE:/test:ro" \
    "$NODE_IMAGE" node /test/framework2-kube.js >/dev/null
  docker run -d --name "$P-platform" --network "$NET" --network-alias platform --env-file "$OUT/platform.env" \
    -e GIT_CONFIG_GLOBAL=/f2/gitconfig -v "$OUT/repos:/repos:ro" -v "$OUT/gitconfig:/f2/gitconfig:ro" \
    -e KUBECONFIG=/f2/kubeconfig -v "$OUT/kubeconfig:/f2/kubeconfig:ro" \
    -p "127.0.0.1:$PLATFORM_PORT:3000" "$image" >/dev/null
  for _ in $(seq 1 240); do
    curl -fsS -o /dev/null "http://127.0.0.1:$PLATFORM_PORT/health" 2>/dev/null && break
    docker inspect -f '{{.State.Running}}' "$P-platform" 2>/dev/null | grep -q true || { docker logs --tail 40 "$P-platform" >&2; return 1; }
    sleep 0.5
  done
  curl -fsS -o /dev/null "http://127.0.0.1:$PLATFORM_PORT/health" || { docker logs --tail 40 "$P-platform" >&2; return 1; }
  docker run -d --name "$P-assets" --network "$NET" -e PORT=3000 "$image" node scripts/serve-platform-assets.js >/dev/null
  docker run -d --name "$P-gate" --network "$NET" -e GATE_PLATFORM_URL=http://platform:3000 -e GATE_UPSTREAM_PORT=3000 \
    -e GATE_FRONTEND_URL=http://$P-frontend:3000 -e PORT=3000 "$image" node scripts/app-gate.js >/dev/null
}

services() {
  say "the frontend server, the data service, the table service, a runner, the AI stand-in, the ingress"
  # Production's side throughout: production's pass key, production's
  # database secret, production's runner token (kubernetes.js manifests).
  docker run -d --name "$P-frontend" --network "$NET" --env-file "$OUT/frontend.env" -e PORT=3000 "$PLATFORM_IMAGE" \
    node scripts/serve-frontend.js >/dev/null
  docker run -d --name "$P-data" --network "$NET" --cpus 1 --memory 512m \
    --network-alias "usernode-wasm-prod-data-pods.$NS.svc" --env-file "$OUT/data.env" \
    -e PORT=3000 -e WASM_DATA_MODE=production -e WASM_PG_HOST=$P-pg -e WASM_PG_PORT=5432 \
    -e CAP=40 -e PER_APP=8 -e LOGINS=4 -e IDLE_MS=5000 "$DATA_IMAGE" >/dev/null
  docker run -d --name "$P-tables" --network "$NET" --cpus 1 --memory 512m --network-alias usernode-wasm-prod-tables \
    --env-file "$OUT/tables.env" -e PORT=3000 -e DSVC_URLS="usernode-wasm-prod-data-pods.$NS.svc:3000" -e DSVC_WATCH_PORT=3001 \
    -e PLATFORM_INTERNAL_URL=http://platform:3000 "$TABLES_IMAGE" >/dev/null
  # PLATFORM_INTERNAL_URL: the declarations path the functions part reads.
  # kubernetes.js does not give the runners it yet (STEP2-BUILD-STEPS.md,
  # "Left"); the contract does, so the stack does.
  docker run -d --name "$P-runner" --network "$NET" --cpus 1 --memory 2g \
    --network-alias usernode-wasm-prod-runner --network-alias usernode-wasm-prod-runner-pods \
    --network-alias "usernode-wasm-prod-runner.$NS.svc" --env-file "$OUT/runner.env" \
    -e PORT=3000 -e WASM_MODULE_URL=http://platform:3000/internal/wasm/modules \
    -e WASM_PROD_DATA_ADDR="usernode-wasm-prod-data-pods.$NS.svc:3000" -e WASM_TEST_HOOKS=0 \
    -e WASM_PLATFORM_URL=http://$P-ai:3000 -e PLATFORM_INTERNAL_URL=http://platform:3000 "$RUNNER_IMAGE" >/dev/null
  docker run -d --name "$P-ai" --network "$NET" -v "$HERE:/test:ro" -e PLATFORM_URL=http://platform:3000 \
    "$NODE_IMAGE" node /test/framework2-ai.js >/dev/null
  local aliases=()
  for h in "${APP_HOSTS[@]}"; do aliases+=(--network-alias "$h.$APPS_DOMAIN"); done
  docker run -d --name "$P-ingress" --network "$NET" "${aliases[@]}" -v "$HERE:/test:ro" -p "127.0.0.1:$INGRESS_PORT:80" \
    -e GATE_URL=http://$P-gate:3000 -e ASSETS_URL=http://$P-assets:3000 "$NODE_IMAGE" node /test/framework2-ingress.js >/dev/null
  for u in "http://127.0.0.1:$INGRESS_PORT/_ingress/health"; do
    for _ in $(seq 1 120); do curl -fsS -o /dev/null "$u" 2>/dev/null && break; sleep 0.5; done
  done
  for c in "$P-runner" "$P-tables" "$P-data" "$P-frontend" "$P-gate" "$P-assets" "$P-ai"; do
    docker inspect -f '{{.State.Running}}' "$c" | grep -q true || { echo "$c is not running" >&2; docker logs --tail 30 "$c" >&2; return 1; }
  done
}

browser() {
  say "a headless Chromium ($PLAYWRIGHT_IMAGE)"
  docker run -d --name "$P-browser" --network "$NET" --shm-size 512m -v "$HERE:/test:ro" -e NODE_PATH=/walker/node_modules \
    --entrypoint node "$PLAYWRIGHT_IMAGE" /test/framework2-browser.js >/dev/null
  for _ in $(seq 1 120); do
    docker exec "$P-browser" node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null && return 0
    sleep 0.5
  done
  docker logs --tail 30 "$P-browser" >&2; return 1
}

# framework2-stack.js, in a container of the platform's image on the stack's
# network: the app hosts resolve, and the platform's modules are at hand.
driver() { # args…
  docker rm -f -v "$P-driver" >/dev/null 2>&1 || true
  docker run --rm --name "$P-driver" --network "$NET" --env-file "$OUT/platform.env" -u "$(id -u):$(id -g)" -e HOME=/tmp \
    -e OUT=/out -e GIT_CONFIG_GLOBAL=/out/gitconfig-driver -v "$OUT:/out" -v "$HERE:/test:ro" -w /app \
    "$DRIVER_IMAGE" node /test/framework2-stack.js "$@"
}

gitconfig() {
  mkdir -p "$OUT/repos" "$OUT/work"
  cat >"$OUT/kubeconfig" <<K
apiVersion: v1
kind: Config
clusters:
- name: standin
  cluster:
    server: http://$P-kube:3000
    insecure-skip-tls-verify: true
contexts:
- name: standin
  context:
    cluster: standin
    user: standin
    namespace: $NS
current-context: standin
users:
- name: standin
  user:
    token: standin
K
  printf '[url "file:///repos/"]\n\tinsteadOf = https://github.com/\n[safe]\n\tdirectory = *\n[uploadpack]\n\tallowAnySHA1InWant = true\n' >"$OUT/gitconfig"
  printf '[safe]\n\tdirectory = *\n' >"$OUT/gitconfig-driver"
}

seed() {
  say "people, projects and repositories"
  driver seed >/dev/null
}

up() {
  down
  images
  keys
  gitconfig
  docker network create "$NET" >/dev/null
  pg
  platform "$PLATFORM_IMAGE"
  services
  browser
  seed
  say "up: ingress 127.0.0.1:$INGRESS_PORT, platform 127.0.0.1:$PLATFORM_PORT, files in $OUT"
}

# The old Grocery List starter, as the base commit's platform makes it (its
# own generator), with its packages and stylesheet as its image build makes
# them; one container per app, named as apps.runtime_name says.
old_apps() {
  say "the old Grocery List starter (base commit's generator), two apps"
  mkdir -p "$OUT/proj"
  [ -f "$OUT/proj/grocery-old/server.js" ] || docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$OUT/proj:/proj" -v "$HERE:/test:ro" \
    -w /app "$BASE_PLATFORM_IMAGE" sh -c 'node /test/generate-project.js /app grocery-list "Grocery Test" /proj/grocery-old >/dev/null \
      && cd /proj/grocery-old && npm ci --include=dev --no-audit --no-fund --loglevel=error >/dev/null && npm run build >/dev/null'
  docker exec -i "$P-pg" psql -q -U postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE app_grocery_old' -c 'CREATE DATABASE app_grocery_oldp' >/dev/null
  local pw jwt
  pw=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$OUT/pg.env")
  jwt=$(sed -n 's/^IFRAME_JWT_PUBLIC_KEY=//p' "$OUT/platform.env")
  for app in old oldp; do
    local id; id=$(sed -n "s/^$app=//p" "$OUT/old-ids.env")
    docker run -d --name "$P-$app" --network "$NET" --network-alias "usernode-app-grocery-$app" -v "$OUT/proj/grocery-old:/app" -w /app \
      -e DATABASE_URL="postgres://postgres:$pw@$P-pg:5432/app_grocery_$app" -e USERNODE_JWT_PUBLIC_KEY="$jwt" \
      -e USERNODE_APP_ID="$id" -e USERNODE_ENV=production -e USERNODE_APP_NAME="Grocery Test" -e USERNODE_APP_SLUG="grocery-$app" \
      -e PORT=3000 "$NODE_IMAGE" node server.js >/dev/null
  done
  for app in old oldp; do
    for _ in $(seq 1 120); do docker exec "$P-$app" wget -q -O /dev/null http://127.0.0.1:3000/health 2>/dev/null && break; sleep 0.5; done
    docker exec "$P-$app" wget -q -O /dev/null http://127.0.0.1:3000/health || { docker logs --tail 30 "$P-$app" >&2; return 1; }
  done
}

line4() {
  [ -n "${BASE_SRC:-}" ] || { echo "BASE_SRC=<the base commit's tree> is needed" >&2; exit 2; }
  down
  images
  platform_image "$BASE_PLATFORM_IMAGE" "$BASE_SRC"
  keys
  gitconfig
  docker network create "$NET" >/dev/null
  pg
  platform "$BASE_PLATFORM_IMAGE"
  services
  browser
  driver old-seed >/dev/null
  old_apps
  say "the declared checks, then the recordings, through the base commit's platform and gate (twice: the second is the noise floor)"
  driver old-checks /out/line4-checks-base.json
  driver old-record /out/line4-base-a.json /out/line4-checks-base.json
  driver old-record /out/line4-base-b.json /out/line4-checks-base.json
  say "the same database and the same app containers, behind this tree's platform and gate"
  docker rm -f -v "$P-platform" "$P-assets" "$P-gate" >/dev/null
  platform "$PLATFORM_IMAGE"
  driver old-record /out/line4-v2.json /out/line4-checks-base.json
  driver old-checks /out/line4-checks-v2.json
  driver old-compare /out/line4-base-a.json /out/line4-base-b.json /out/line4-noise.json || true
  driver old-compare /out/line4-base-a.json /out/line4-v2.json /out/line4.json /out/line4-checks-base.json /out/line4-checks-v2.json
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  lines)
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    status=0
    stamp=$(date -u +%H%M%S)
    # Each container's CPU and memory every 2 s while the lines run.
    ( while :; do docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' $(docker ps --format '{{.Names}}' | grep "^$P-") 2>/dev/null \
        | sed "s/^/$(date -u +%T) /"; sleep 2; done ) >"$OUT/stats-$stamp.log" &
    stats=$!
    driver lines "${2:-1,2,3,5,6}" || status=$?
    kill "$stats" 2>/dev/null || true
    docker logs --since "$since" "$P-pg" >"$OUT/pg-$stamp.log" 2>&1 || true
    # The runner's own record of every module it built, for line 1 (a
    # frontend-only release should build none).
    docker logs --since "$since" "$P-runner" 2>&1 | grep '"msg":"built"' >"$OUT/runner-builds-$(date -u +%H%M%S).log" || true
    exit $status
    ;;
  line4) line4 ;;
  images) images ;;
  driver) shift; driver "$@" ;;
  seed) seed ;;
  *) sed -n '2,30p' "$0" >&2; exit 2 ;;
esac
