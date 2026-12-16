#!/bin/sh
# Per-exec Codex (codex_openrouter) runner for the long-lived worker
# container. Sibling of run-cc.sh — identical __USERNODE_* output contract
# so the host's journal consumer (worker.js parseLine) is unchanged:
#   __USERNODE_PHASE__  <phase>
#   __USERNODE_RESULT__ cc_exit=N ... agent_backend=codex_openrouter ...
#   __USERNODE_WARN__   <msg>
#   __USERNODE_ERROR__  <msg>
#
# The worker connects to OpenRouter using the user's key, injected per-turn
# on this specific
# `docker exec` as OPENROUTER_API_KEY. It is NOT persisted in the warm
# container's env/filesystem by the platform. Company-funded key material is
# stored internally and is never returned by the user-facing API. No platform
# relay. A worker-local request adapter supplies the output cap that the
# pinned Codex CLI omits; its listener exists only during this invocation.
#
# Required env: PROMPT_FILE, BRANCH, SESSION_ID, PLATFORM_URL,
#   OPENROUTER_API_KEY, AGENT_MODEL
# Optional: MODE (build|scout, default build; every shots turn
#   runs on Claude Code through run-cc.sh, so MODE=shots is refused
#   before anything starts), AGENT_REASONING_EFFORT, AGENT_THREAD_ID,
#   AGENT_MODEL_NAME, AGENT_MODEL_CONTEXT_WINDOW,
#   AGENT_MODEL_SUPPORTS_REASONING, AGENT_MODEL_REASONING_EFFORTS,
#   AGENT_MODEL_SUPPORTS_IMAGES (read by build-codex-model-catalog.js),
#   COMMIT_MSG, TURN_UUID, OPENROUTER_API_BASE, WORKER_JWT (build-only),
#   AGENT_PROVIDER_SHORTLIST (read by codex-openrouter-request.js),
#   BUILD_PROFILE (first_version: no visible_changes server, and the
#   Homeroom read tools narrowed to get_platform_conventions, as run-cc.sh),
#   AGENT_HARNESS (codex, the default; pi or dsh where a bot configuration
#   names one for the stage: the same turn, with the CLI started and its
#   output put in Codex's event shapes by harness-openrouter-request.js,
#   which alone holds the key)

set -u

die() {
  echo "__USERNODE_ERROR__ $*"
  exit 1
}

: "${PROMPT_FILE:?PROMPT_FILE required}"
[ -s "$PROMPT_FILE" ] || die "prompt file missing or empty: $PROMPT_FILE"
: "${SESSION_ID:?SESSION_ID required}"
: "${PLATFORM_URL:?PLATFORM_URL required}"
: "${OPENROUTER_API_KEY:?OPENROUTER_API_KEY required}"
: "${AGENT_MODEL:?AGENT_MODEL required}"
: "${MODE:=build}"
: "${AGENT_REASONING_EFFORT:=}"
: "${AGENT_MODEL_NAME:=}"
: "${AGENT_MODEL_CONTEXT_WINDOW:=}"
: "${AGENT_MODEL_MAX_OUTPUT_TOKENS:=}"
: "${AGENT_MODEL_SUPPORTS_REASONING:=}"
: "${AGENT_MODEL_REASONING_EFFORTS:=}"
: "${AGENT_MODEL_SUPPORTS_TOOLS:=}"
: "${AGENT_THREAD_ID:=}"
: "${COMMIT_MSG:=Changes via Homeroom (Codex)}"
: "${TURN_UUID:=}"
: "${WORKER_JWT:=}"
: "${BRANCH:=}"
: "${BUILD_PROFILE:=}"
FIRST_VERSION_BUILD=""
if [ "$MODE" = "build" ] && [ "$BUILD_PROFILE" = "first_version" ]; then
  FIRST_VERSION_BUILD=1
fi
case "$MODE" in
  build|scout) ;;
  shots) die "shots turns run on Claude Code (run-cc.sh)" ;;
  *) die "unsupported MODE: $MODE" ;;
esac
# Which CLI runs the turn. pi and DeepSeek's harness pass every command the
# model runs their own environment, so the key is taken out of this script's
# exported environment before anything else runs, as run-cc.sh does for
# Claude Code: git, the in-loop database, the commit (and any hook the agent
# left behind) never see it, and run_harness below hands it to the request
# wrapper alone.
: "${AGENT_HARNESS:=codex}"
HARNESS_TURN_KEY=""
case "$AGENT_HARNESS" in
  codex) ;;
  pi|dsh)
    HARNESS_TURN_KEY="$OPENROUTER_API_KEY"
    unset OPENROUTER_API_KEY
    ;;
  *) die "unsupported AGENT_HARNESS: $AGENT_HARNESS" ;;
esac
# Scout must NEVER receive push authority (review #4): WORKER_JWT is
# required for build (to push) but must be empty for scout.
if [ "$MODE" = "build" ] && [ -z "$WORKER_JWT" ]; then
  die "WORKER_JWT required for build mode"
fi
if [ "$MODE" = "scout" ]; then
  WORKER_JWT=""
fi
export WORKER_JWT

WORKSPACE_DIR="${WORKSPACE_DIR:-/home/node/workspace}"
cd "$WORKSPACE_DIR" || die "no workspace: $WORKSPACE_DIR"

# Session-branch integrity helpers, shared with run-cc.sh.
. "$(dirname "$0")/session-branch.sh"
# The container's memory, for the result line (mem_peak_mib and the rest).
. "$(dirname "$0")/memory-fields.sh"

# Pre-exec hygiene: start from a known-good tree (same as run-cc.sh): main
# and this session's branch only, the turn on the session branch, and for a
# build no untracked leftovers from an earlier turn.
echo "__USERNODE_PHASE__ refresh"
if ! usernode_fetch_session_refs; then
  echo "__USERNODE_WARN__ git fetch failed; continuing with local state"
fi
if git rev-parse --verify "origin/$BRANCH" >/dev/null 2>&1; then
  if [ "$MODE" = "build" ]; then
    usernode_start_turn_on_session_branch clean_untracked || \
      echo "__USERNODE_WARN__ git reset failed"
  else
    usernode_start_turn_on_session_branch || \
      echo "__USERNODE_WARN__ git reset failed"
  fi
elif [ "$MODE" = "build" ]; then
  die "branch missing upstream: origin/$BRANCH"
fi

# The same throwaway Postgres preparation that Claude build turns receive.
# Without it the supplied INLOOP_DATABASE_URL points at no server, and the
# agent burns its turn trying to repair a test environment it did not break.
if [ "$MODE" = "build" ]; then
  sh "$(dirname "$0")/start-inloop-db.sh" \
    || echo "__USERNODE_WARN__ in-loop postgres setup failed"
  if [ "${HOMEROOM_REACT_PREVIEW:-}" = 1 ]; then
    . "$(dirname "$0")/start-react-preview.sh"
  fi
fi

# Everything between here and the closing brace is the Codex CLI's own
# setup: its home, its model catalog and its config.toml. pi and DeepSeek's
# harness get theirs from harness-openrouter-request.js instead.
write_codex_config() {
# Codex home lives INSIDE the persistent Claude volume so session/rollout
# state survives worker eviction. Export it so Codex reads the direct
# OpenRouter config and persistent rollout dir.
export CODEX_HOME="${CODEX_HOME:-/home/node/.claude/codex-home}"
mkdir -p "$CODEX_HOME"

# TOML-safe escaping (quotes/backslashes/newlines) so attacker-controlled
# model strings cannot inject extra TOML/MCP sections into config.toml.
toml_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e ':a;N;$!ba;s/\n/\\n/g'
}
ESCAPED_MODEL=$(toml_escape "$AGENT_MODEL")
OPENROUTER_API_BASE="${OPENROUTER_API_BASE:-https://openrouter.ai/api/v1}"
ESCAPED_BASE=$(toml_escape "$OPENROUTER_API_BASE")
if [ -n "$AGENT_REASONING_EFFORT" ]; then
  ESCAPED_EFFORT=$(toml_escape "$AGENT_REASONING_EFFORT")
fi

# The worker container is the security boundary for repository commands.
# Running Codex's Linux bwrap sandbox inside it requires unprivileged user
# namespaces, which the production worker kernel deliberately does not grant.
# Disable only that nested layer; Docker confinement and the mode-specific
# narrow credentials remain in force around the whole turn.
SANDBOX_MODE=danger-full-access

# Install metadata for the exact OpenRouter slug selected by the user. Codex's
# bundled catalog contains only OpenAI-native slugs; without this catalog it
# emits a scary-but-nonfatal unknown-model diagnostic and uses degraded
# fallback context/tool metadata for every other OpenRouter model.
MODEL_CATALOG_PATH="$CODEX_HOME/openrouter-model-catalog.json"
MODEL_CATALOG_TMP=$(mktemp "$CODEX_HOME/openrouter-model-catalog.json.tmp.XXXXXX") \
  || die "could not create OpenRouter model metadata"
MODEL_CATALOG_BUILDER="$(dirname "$0")/build-codex-model-catalog.js"
if ! node "$MODEL_CATALOG_BUILDER" > "$MODEL_CATALOG_TMP"; then
  rm -f "$MODEL_CATALOG_TMP"
  die "could not generate OpenRouter model metadata"
fi
if grep -Fq -- "$OPENROUTER_API_KEY" "$MODEL_CATALOG_TMP"; then
  rm -f "$MODEL_CATALOG_TMP"
  die "refusing model metadata containing the OpenRouter key"
fi
chmod 600 "$MODEL_CATALOG_TMP" \
  || { rm -f "$MODEL_CATALOG_TMP"; die "could not secure OpenRouter model metadata"; }
mv -f "$MODEL_CATALOG_TMP" "$MODEL_CATALOG_PATH" \
  || { rm -f "$MODEL_CATALOG_TMP"; die "could not install OpenRouter model metadata"; }
ESCAPED_MODEL_CATALOG_PATH=$(toml_escape "$MODEL_CATALOG_PATH")

# Generate into a private temporary file and atomically replace the previous
# per-turn config. Keep every static TOML byte in quoted heredocs: an unquoted
# heredoc performs command substitution, even inside TOML comments. The old
# writer contained backtick-wrapped command names in a comment, which executed
# those commands and persisted the complete worker environment (including the
# OpenRouter key) into config.toml. Dynamic values are emitted separately after
# TOML escaping so there is no executable shell syntax in the template.
CONFIG_TMP=$(mktemp "$CODEX_HOME/config.toml.tmp.XXXXXX") \
  || die "could not create Codex config"
if ! {
  printf 'model_provider = "usernode_openrouter"\n'
  printf 'model = "%s"\n' "$ESCAPED_MODEL"
  printf 'model_catalog_json = "%s"\n' "$ESCAPED_MODEL_CATALOG_PATH"
  if [ -n "$AGENT_REASONING_EFFORT" ]; then
    printf 'model_reasoning_effort = "%s"\n' "$ESCAPED_EFFORT"
  fi
  printf '\n'
  printf 'sandbox_mode = "%s"\n' "$SANDBOX_MODE"
  cat <<'TOML'
approval_policy = "never"
check_for_update_on_startup = false

[analytics]
enabled = false

[features]
apps = false
plugins = false

[shell_environment_policy]
TOML
  # #2779: the read-only Homeroom grant stays out of commands the model
  # launches, like the provider key. Only its MCP bridge receives it.
  if [ -n "${HOMEROOM_MCP_TOKEN:-}" ]; then
    printf 'exclude = ["OPENROUTER_API_KEY", "HOMEROOM_MCP_TOKEN"]\n'
  else
    printf 'exclude = ["OPENROUTER_API_KEY"]\n'
  fi
  cat <<'TOML'

[agents]
enabled = false

[model_providers.usernode_openrouter]
name = "OpenRouter"
TOML
  printf 'base_url = "%s"\n' "$ESCAPED_BASE"
  # Codex retries a dropped stream five times by default. A provider that
  # is refusing the request (out of credit, a rejected key) refuses every
  # retry too, so the default budget turns one refusal into a minute of
  # identical "Reconnecting..." lines. Three rides out a genuine blip
  # without hiding a hard refusal (#2676).
  cat <<'TOML'
wire_api = "responses"
env_key = "OPENROUTER_API_KEY"
stream_max_retries = 3
request_max_retries = 3
TOML
  # #2380: browser parity with hosted Claude build turns. This is the
  # platform-seeded config, never a repository .mcp.toml. Scout remains
  # browser-free.
  if [ "$MODE" = "build" ]; then
    ESCAPED_BROWSER_CONFIG=$(toml_escape "${BROWSER_PW_CONFIG:-/home/node/.usernode-playwright.json}")
    cat <<'TOML'

[mcp_servers.playwright]
command = "/usr/local/bin/playwright-mcp"
TOML
    ESCAPED_BROWSER_OUTPUT=$(toml_escape "${BROWSER_OUTPUT_DIR:-/tmp/usernode-playwright-output}")
    printf 'args = ["--browser", "chromium", "--headless", "--isolated", "--no-sandbox", "--config", "%s", "--output-dir", "%s", "--file-paths", "absolute"]\n' "$ESCAPED_BROWSER_CONFIG" "$ESCAPED_BROWSER_OUTPUT"
    cat <<'TOML'
startup_timeout_sec = 30
tool_timeout_sec = 60
TOML
    # A first version declares no visible changes (homeroom-bot-live.js
    # buildPrompt), and every tool loaded rides on every model request.
    if [ -z "$FIRST_VERSION_BUILD" ]; then
      cat <<'TOML'

[mcp_servers.visible_changes]
command = "node"
args = ["/usr/local/bin/visible-changes-mcp.js"]
env_vars = ["WORKER_JWT", "SESSION_ID", "PLATFORM_URL"]
enabled_tools = ["declare_visible_changes", "declare_diagram"]
startup_timeout_sec = 15
tool_timeout_sec = 30
TOML
    fi
  fi
  # #2779: the coding agent's read-only Homeroom tools, for a build or scout
  # turn the platform issued a grant to. The bridge receives the grant from
  # this process's environment through env_vars; the config names only the
  # variable, never its value.
  if [ -n "${HOMEROOM_MCP_TOKEN:-}" ] && { [ "$MODE" = "build" ] || [ "$MODE" = "scout" ]; }; then
    cat <<'TOML'

[mcp_servers.homeroom]
command = "node"
args = ["/usr/local/bin/homeroom-read-mcp.js"]
env_vars = ["HOMEROOM_MCP_TOKEN", "PLATFORM_URL"]
TOML
    # A brand-new app has nothing but the conventions to read.
    if [ -z "$FIRST_VERSION_BUILD" ]; then
      echo 'enabled_tools = ["get_platform_conventions", "get_app", "list_requests", "get_request", "get_proposal", "get_change"]'
    else
      echo 'enabled_tools = ["get_platform_conventions"]'
    fi
    cat <<'TOML'
startup_timeout_sec = 15
tool_timeout_sec = 30
TOML
  fi
} > "$CONFIG_TMP"; then
  rm -f "$CONFIG_TMP"
  die "could not write Codex config"
fi

# Defense in depth: the provider credential belongs only in this process's
# environment. Refuse to launch Codex if a future config change ever persists
# the literal key again.
if grep -Fq -- "$OPENROUTER_API_KEY" "$CONFIG_TMP"; then
  rm -f "$CONFIG_TMP"
  die "refusing Codex config containing the OpenRouter key"
fi
if [ -n "${HOMEROOM_MCP_TOKEN:-}" ] && grep -Fq -- "$HOMEROOM_MCP_TOKEN" "$CONFIG_TMP"; then
  rm -f "$CONFIG_TMP"
  die "refusing Codex config containing the Homeroom grant"
fi
chmod 600 "$CONFIG_TMP" || { rm -f "$CONFIG_TMP"; die "could not secure Codex config"; }
mv -f "$CONFIG_TMP" "$CODEX_HOME/config.toml" \
  || { rm -f "$CONFIG_TMP"; die "could not install Codex config"; }

# Export the user's key for this process only.
export OPENROUTER_API_KEY
}
if [ "$AGENT_HARNESS" = "codex" ]; then
  write_codex_config
fi

CODEX_EXIT=0
AGENT_THREAD_OUT="$AGENT_THREAD_ID"
TMP_JSONL=$(mktemp /home/node/.usernode/turn-codex-XXXX.jsonl 2>/dev/null || mktemp)

# The prompt is fed on stdin (a detached docker exec has no inherited
# stdin). Dash has no PIPESTATUS, so we capture codex's exit code via a
# subshell that writes it to a status file, and stream codex output LIVE
# to the turn journal through tee (review P4: long turns must show tool/
# edit progress in real time, not only after codex exits). The same tee
# writes a copy to TMP_JSONL for thread-id extraction and resume-failure
# classification.

CODEX_RUN_EXIT=0
TMP_STATUS=$(mktemp /home/node/.usernode/turn-codex-status-XXXX 2>/dev/null || mktemp)

# Codex JSONL includes command output. Scrub the exact per-turn credential
# before it reaches either tee's temporary copy or the host's durable turn
# journal. awk's index/substr path is literal (not regex based), so keys that
# contain replacement or regex metacharacters are handled safely.
#
# mawk (the image's awk) reads a pipe until its input buffer is full before
# it processes a line, and that buffer grows to the longest line it has read.
# Without -W interactive, one large command output holds the journal back by
# that many bytes for the rest of the turn, so live progress stops until
# enough later output arrives to fill it again.
if command -v mawk >/dev/null 2>&1; then REDACT_AWK="mawk -W interactive"; else REDACT_AWK=awk; fi
redact_codex_stream() {
  # The key is handed to awk alone: for pi and DeepSeek's harness it is no
  # longer in this script's environment (HARNESS_TURN_KEY above).
  # shellcheck disable=SC2086
  OPENROUTER_API_KEY="${HARNESS_TURN_KEY:-${OPENROUTER_API_KEY:-}}" $REDACT_AWK '
    BEGIN { secret = ENVIRON["OPENROUTER_API_KEY"]; grant = ENVIRON["HOMEROOM_MCP_TOKEN"] }
    {
      # Codex emits a structured JSON retry event immediately after this
      # internal Rust warning. Drop the duplicate implementation detail so
      # users see the provider-neutral retry message from the JSON adapter.
      if ($0 ~ / WARN codex_core::responses_retry:/) next
      if ($0 == "Reading additional input from stdin...") next
      if (secret != "") {
        while ((at = index($0, secret)) > 0) {
          $0 = substr($0, 1, at - 1) "****" substr($0, at + length(secret))
        }
      }
      # #2779: the read-only Homeroom grant, scrubbed the same literal way.
      if (grant != "") {
        while ((at = index($0, grant)) > 0) {
          $0 = substr($0, 1, at - 1) "****" substr($0, at + length(grant))
        }
      }
      print
      fflush()
    }
  '
}

start_codex() {
  # shellcheck disable=SC2086
  ( "$@" < "$PROMPT_FILE"; echo $? > "$TMP_STATUS" ) 2>&1 \
    | redact_codex_stream \
    | tee "$TMP_JSONL"
  CODEX_RUN_EXIT=$(cat "$TMP_STATUS")
}

CODEX_REQUEST_WRAPPER="$(dirname "$0")/codex-openrouter-request.js"
HARNESS_REQUEST_WRAPPER="$(dirname "$0")/harness-openrouter-request.js"
# A function, so the key rides on the wrapper's own environment and on no
# command line.
run_harness() {
  OPENROUTER_API_KEY="$HARNESS_TURN_KEY" node "$HARNESS_REQUEST_WRAPPER"
}

# What HEAD was when the agent started, so the commit step can tell whether
# the agent committed its own work this turn.
TURN_START_SHA=$(git rev-parse HEAD 2>/dev/null || echo "")

# A scout is read-only by contract: it reads the repository and writes the
# spec as its final message. run-cc.sh enforces that with
# --disallowed-tools; Codex runs danger-full-access inside this container
# (see SANDBOX_MODE above) and has no equivalent switch. So whatever a
# scout edits, creates or commits is put back before the next build's
# `git add -A` could publish it. Files that were already untracked before the scout are kept.
SCOUT_BASE_SHA=""
SCOUT_PRE_UNTRACKED=""
if [ "$MODE" = "scout" ] && git rev-parse --verify HEAD >/dev/null 2>&1; then
  SCOUT_BASE_SHA=$(git rev-parse HEAD)
  SCOUT_PRE_UNTRACKED=$(mktemp /home/node/.usernode/scout-untracked-XXXX 2>/dev/null || mktemp)
  git ls-files --others --exclude-standard > "$SCOUT_PRE_UNTRACKED" 2>/dev/null || true
fi
restore_scout_tree() {
  [ -n "$SCOUT_BASE_SHA" ] || return 0
  SCOUT_NEW_UNTRACKED=$(git ls-files --others --exclude-standard 2>/dev/null \
    | grep -vxF -f "$SCOUT_PRE_UNTRACKED" || true)
  if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ] \
    || [ -n "$SCOUT_NEW_UNTRACKED" ] \
    || [ "$(git rev-parse HEAD 2>/dev/null)" != "$SCOUT_BASE_SHA" ]; then
    echo "__USERNODE_WARN__ scout changed the repository; discarding its changes"
  fi
  # A mixed reset first, so a scout commit's files return to the working
  # tree rather than being deleted: one that swept an already-untracked file
  # into its commit must not cost the user that file. Tracked content then
  # goes back to the base, and only the files the scout added are removed.
  if git reset --quiet "$SCOUT_BASE_SHA" 2>/dev/null; then
    git checkout --quiet -- . 2>/dev/null || true
  else
    echo "__USERNODE_WARN__ could not restore the tree after the scout"
  fi
  SCOUT_NEW_UNTRACKED=$(git ls-files --others --exclude-standard 2>/dev/null \
    | grep -vxF -f "$SCOUT_PRE_UNTRACKED" || true)
  if [ -n "$SCOUT_NEW_UNTRACKED" ]; then
    printf '%s\n' "$SCOUT_NEW_UNTRACKED" | while IFS= read -r scout_path; do
      [ -n "$scout_path" ] && rm -f -- "$scout_path"
    done
  fi
  rm -f "$SCOUT_PRE_UNTRACKED" 2>/dev/null
  SCOUT_BASE_SHA=""
}

if [ "$AGENT_HARNESS" != "codex" ]; then
  if [ -n "$AGENT_THREAD_ID" ]; then
    echo "__USERNODE_PHASE__ $AGENT_HARNESS (resume $AGENT_THREAD_ID, mode $MODE)"
  else
    echo "__USERNODE_PHASE__ $AGENT_HARNESS (mode $MODE)"
  fi
  start_codex run_harness
  # 86 is the wrapper's own: it found no saved conversation under
  # AGENT_THREAD_ID and started nothing, so no model call was made. The host
  # owns attempt accounting, as for Codex below: ask it for a fresh attempt.
  if [ -n "$AGENT_THREAD_ID" ] && [ "$CODEX_RUN_EXIT" -eq 86 ]; then
    echo "__USERNODE_WARN__ $AGENT_HARNESS conversation missing; requesting fresh retry"
    rm -f "$TMP_STATUS" "$TMP_JSONL" 2>/dev/null
    restore_scout_tree
    echo "__USERNODE_RESULT__ cc_exit=$CODEX_RUN_EXIT ahead=0 behind=0 sha= push_ok=0 mode=$MODE agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id= agent_exit=$CODEX_RUN_EXIT agent_retry_fresh=1$(usernode_memory_fields)"
    exit "$CODEX_RUN_EXIT"
  fi
  # A resumed turn that failed keeps no thread id, as a failed Codex resume.
  if [ -n "$AGENT_THREAD_ID" ] && [ "$CODEX_RUN_EXIT" -ne 0 ]; then
    AGENT_THREAD_OUT=""
  fi
elif [ -n "$AGENT_THREAD_ID" ]; then
  echo "__USERNODE_PHASE__ codex (resume $AGENT_THREAD_ID, mode $MODE)"
  start_codex node "$CODEX_REQUEST_WRAPPER" exec resume --dangerously-bypass-approvals-and-sandbox "$AGENT_THREAD_ID" - --json
  if [ "$CODEX_RUN_EXIT" -ne 0 ]; then
    # Only retry fresh for a genuinely missing/stale thread (review P4):
    # auth/credit/rate-limit/unknown failures must NOT re-run (they'd
    # repeat billed work against a partially modified tree). The JSONL also
    # contains agent messages and command output, so classify only top-level
    # terminal errors and fail closed if any turn/item activity was observed.
    RESUME_CLASSIFIER="$(dirname "$0")/classify-codex-resume.js"
    if node "$RESUME_CLASSIFIER" "$TMP_JSONL"; then
      # Do not run a second physical Codex request inside this runner. The
      # host owns attempt accounting, so ask it to dispatch a fresh attempt
      # with a new agent_turns row and no resume id.
      echo "__USERNODE_WARN__ codex thread missing (exit $CODEX_RUN_EXIT); requesting fresh retry"
      rm -f "$TMP_STATUS" "$TMP_JSONL" 2>/dev/null
      restore_scout_tree
      echo "__USERNODE_RESULT__ cc_exit=$CODEX_RUN_EXIT ahead=0 behind=0 sha= push_ok=0 mode=$MODE agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id= agent_exit=$CODEX_RUN_EXIT agent_retry_fresh=1$(usernode_memory_fields)"
      exit "$CODEX_RUN_EXIT"
    else
      echo "__USERNODE_WARN__ codex resume failed (exit $CODEX_RUN_EXIT); NOT retrying fresh"
      CODEX_EXIT=$CODEX_RUN_EXIT
      AGENT_THREAD_OUT=""
      restore_scout_tree
      # The failed resume's output was already streamed live; emit a
      # terminal result so the host doesn't wait forever, then bail.
      echo "__USERNODE_RESULT__ cc_exit=$CODEX_RUN_EXIT ahead=0 behind=0 sha= push_ok=0 mode=$MODE agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id= agent_exit=$CODEX_RUN_EXIT$(usernode_memory_fields)"
      exit "$CODEX_RUN_EXIT"
    fi
  fi
else
  echo "__USERNODE_PHASE__ codex (mode $MODE)"
  start_codex node "$CODEX_REQUEST_WRAPPER" exec --dangerously-bypass-approvals-and-sandbox - --json
fi
CODEX_EXIT=$CODEX_RUN_EXIT
rm -f "$TMP_STATUS" 2>/dev/null
# Read once the agent is done: the most the container used by then.
MEMORY_FIELDS=$(usernode_memory_fields)

# Extract the thread id from thread.started for resume on the next turn.
if [ -z "$AGENT_THREAD_OUT" ]; then
  EXTRACTED=$(grep -o '"type":"thread.started","thread_id":"[^"]*"' "$TMP_JSONL" | head -1 | sed 's/.*"thread_id":"//;s/"$//')
  if [ -n "$EXTRACTED" ]; then
    AGENT_THREAD_OUT="$EXTRACTED"
  fi
fi
rm -f "$TMP_JSONL" 2>/dev/null

if [ "$MODE" = "scout" ]; then
  restore_scout_tree
  echo "__USERNODE_PHASE__ done"
  echo "__USERNODE_RESULT__ cc_exit=$CODEX_EXIT ahead=0 behind=0 sha= push_ok=0 mode=$MODE agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id=$AGENT_THREAD_OUT agent_exit=$CODEX_EXIT$MEMORY_FIELDS"
  exit "$CODEX_EXIT"
fi

# A failed (non-zero) codex turn must NOT be committed or pushed — doing so
# would publish partial/incomplete work. Emit a terminal result and bail.
if [ "$CODEX_EXIT" -ne 0 ]; then
  echo "__USERNODE_WARN__ codex exited non-zero ($CODEX_EXIT); skipping commit/push"
  echo "__USERNODE_PHASE__ done"
  echo "__USERNODE_RESULT__ cc_exit=$CODEX_EXIT ahead=0 behind=0 sha= push_ok=0 mode=build agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id=$AGENT_THREAD_OUT agent_exit=$CODEX_EXIT$MEMORY_FIELDS"
  exit "$CODEX_EXIT"
fi

# Same settling as run-cc.sh: the agent's commits on a branch of its own are
# brought onto the session branch; work that does not build on it is
# neither committed nor pushed, and is reported as branch_mismatch=1.
echo "__USERNODE_PHASE__ commit"
if usernode_settle_session_branch; then
  usernode_commit_leftovers "$TURN_START_SHA" "$COMMIT_MSG"
fi

usernode_source_git fetch origin main --quiet 2>/dev/null || true
AHEAD=$(git rev-list --count origin/main..HEAD 2>/dev/null || echo 0)
BEHIND=$(git rev-list --count "HEAD..origin/main" 2>/dev/null || echo 0)
SHA=$(git rev-parse HEAD 2>/dev/null || echo "")
BRANCH_MISMATCH_FIELD=""
if [ -n "$USERNODE_BRANCH_MISMATCH" ]; then
  AHEAD=0
  SHA=""
  BRANCH_MISMATCH_FIELD=" branch_mismatch=1"
fi

echo "__USERNODE_RESULT__ cc_exit=$CODEX_EXIT ahead=$AHEAD behind=$BEHIND sha=$SHA push_ok=0 mode=build agent_backend=codex_openrouter agent_model=$AGENT_MODEL agent_thread_id=$AGENT_THREAD_OUT agent_exit=$CODEX_EXIT$BRANCH_MISMATCH_FIELD$MEMORY_FIELDS"
exit "$CODEX_EXIT"
