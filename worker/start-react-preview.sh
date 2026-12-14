# Sourced after the per-turn checkout and local PostgreSQL are ready.
# Keep the preview alive for the agent and release its port at turn end.
mkdir -p .homeroom
env -i PATH="$PATH" HOME="$HOME" INLOOP_DATABASE_URL="$INLOOP_DATABASE_URL" \
  HOMEROOM_REACT_TOOLCHAIN="$HOMEROOM_REACT_TOOLCHAIN" HOMEROOM_WASM_BIN_DIR="$HOMEROOM_WASM_BIN_DIR" \
  social-vibecoding app dev --port "$INLOOP_PORT" >.homeroom/preview.log 2>&1 &
react_preview_pid=$!
trap 'kill "$react_preview_pid" 2>/dev/null || true; wait "$react_preview_pid" 2>/dev/null || true' EXIT
react_preview_ready() {
  grep -q '^Serving ' .homeroom/preview.log &&
    curl -fsS --max-time 2 "http://127.0.0.1:$INLOOP_PORT/src/main.tsx" >/dev/null 2>&1
}
react_wait=0
while kill -0 "$react_preview_pid" 2>/dev/null && ! react_preview_ready; do
  react_wait=$((react_wait + 1))
  [ "$react_wait" -lt 240 ] || break
  sleep 0.25
done
if react_preview_ready; then
  echo "__USERNODE_PHASE__ react-preview-ready"
  # Use the existing local starter and discard the count. Never probe a deployed app.
  if [ "${HOMEROOM_MEASURE_STARTER:-}" = 1 ] && [ -w src/main.tsx ] &&
    curl -fsS --max-time 1 "http://127.0.0.1:$INLOOP_PORT/_homeroom/v1/t/entries/count" 2>/dev/null |
      node -e 'try { const {count} = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(Number.isInteger(count) && count >= 0 ? 0 : 1) } catch { process.exit(1) }'; then
    echo "__USERNODE_PHASE__ starter-data-ready"
  fi
else
  echo "__USERNODE_WARN__ Open .homeroom/preview.log to diagnose the React preview"
fi

# app test runs inside the agent's shell. Forward only bounded timing records
# at turn exit, independently of how the agent redirects its command output.
# Keep a descriptor on the original file, never reopen a project-supplied path.
if [ "${HOMEROOM_VITE_OBSERVER:-}" = turn ] && vite_log=$(mktemp /tmp/hr-vite-XXXXXXXXXX); then
  exec 9<"$vite_log"
  export HOMEROOM_VITE_OBSERVER="$vite_log"
  flush_vite() {
    head -c 16384 <&9 | LC_ALL=C grep -E '^__HR_VITE__ [0-9a-f-]{36} (passed|failed) [0-9]{1,8} ([0-9a-f]{64}|-)$' || true
    rm -f "$vite_log" || true
  }
  trap 'flush_vite; kill "$react_preview_pid" 2>/dev/null || true; wait "$react_preview_pid" 2>/dev/null || true' EXIT
fi
