# #6536's sync parse gate runs esbuild (worker/sync-parse-check.js). npm's
# prebuilt esbuild binaries carry the Go they were built with (0.25.12, the
# frontend's pin: Go 1.23.12), whose standard library the release's image
# scan flags as new in this image, which blocked every release on 9 Nov 2026.
# So the gate's esbuild is compiled here from the same version's source with
# a patched Go, and only that one binary reaches the image below.
ARG RUST_IMAGE=rust:1.97.1-slim-trixie@sha256:8e8cf8f7fd54a2d23d5a743b3a03f56e26b6c774276c33fa0595111704ebb15c
ARG DEBIAN_IMAGE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
ARG ESBUILD_VERSION=0.25.12
# The functions' runner bundles with its own (runtime/wasm/Dockerfile.runner).
ARG RUNNER_ESBUILD_VERSION=0.28.2
FROM golang:1.27.4-trixie AS esbuild-build
ARG ESBUILD_VERSION
RUN CGO_ENABLED=0 GOTOOLCHAIN=local GOBIN=/out \
    go install -trimpath "github.com/evanw/esbuild/cmd/esbuild@v${ESBUILD_VERSION}" \
  && test "$(/out/esbuild --version)" = "${ESBUILD_VERSION}"
ARG RUNNER_ESBUILD_VERSION
RUN CGO_ENABLED=0 GOTOOLCHAIN=local GOBIN=/out/runner \
    go install -trimpath "github.com/evanw/esbuild/cmd/esbuild@v${RUNNER_ESBUILD_VERSION}" \
  && test "$(/out/runner/esbuild --version)" = "${RUNNER_ESBUILD_VERSION}"

# The hosted agent has no Docker daemon. Build the production services from
# this release once, then run the binaries beside the worker's own PostgreSQL:
# the data and table services, and the runner of an app's server functions.
FROM ${RUST_IMAGE} AS app-services
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends libclang-dev && rm -rf /var/lib/apt/lists/*
ARG CARGO_AUDITABLE_VERSION=0.7.8
RUN cargo install --locked "cargo-auditable@${CARGO_AUDITABLE_VERSION}"
# The crates they depend on (Wasmtime among them) are a layer of their own, as
# in runtime/wasm/Dockerfile.runner, whose comment says why.
COPY runtime/wasm/Cargo.toml runtime/wasm/Cargo.lock ./
COPY runtime/wasm/common/Cargo.toml common/Cargo.toml
COPY runtime/wasm/runner/Cargo.toml runner/Cargo.toml
COPY runtime/wasm/dsvc/Cargo.toml dsvc/Cargo.toml
COPY runtime/wasm/tables/Cargo.toml tables/Cargo.toml
RUN mkdir -p common/src runner/src dsvc/src tables/src \
 && touch common/src/lib.rs tables/src/lib.rs \
 && for crate in runner dsvc tables; do echo 'fn main() {}' > "$crate/src/main.rs"; done \
 && cargo auditable build --release --locked -p wasm-data -p wasm-tables -p wasm-runner \
 && cargo clean --release --locked -p wasm-common -p wasm-runner -p wasm-data -p wasm-tables \
 && rm -rf common/src runner/src dsvc/src tables/src
COPY runtime/wasm/common ./common
COPY runtime/wasm/dsvc ./dsvc
COPY runtime/wasm/tables ./tables
COPY runtime/wasm/runner ./runner
RUN touch common/src/lib.rs runner/src/main.rs dsvc/src/main.rs tables/src/lib.rs tables/src/main.rs \
 && cargo auditable build --release --locked -p wasm-data -p wasm-tables -p wasm-runner \
 && cp target/release/wasm-data target/release/wasm-tables target/release/wasm-runner /usr/local/bin/

# The engines the functions' runner loads: intl-build, plugin-build and
# app-engines are runtime/wasm/Dockerfile.runner's stages (its `tools`, less
# the stylesheet), where they are explained. The same steps, so an app's
# functions run here on the engine production has
# (tests/kubernetes-deployment-contract.test.js keeps the two alike).
FROM --platform=${BUILDPLATFORM} node:22.23.4-alpine AS intl-build
WORKDIR /intl
COPY runtime/wasm/intl/package.json runtime/wasm/intl/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
COPY runtime/wasm/intl ./
RUN sh ./build.sh /opt/prelude

FROM --platform=${BUILDPLATFORM} ${RUST_IMAGE} AS plugin-build
ARG BUILDARCH
ARG WASI_SDK_VERSION=24.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates clang curl libclang-dev \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "${BUILDARCH}" in \
      amd64) sdk=x86_64-linux; sdk_sha=c6c38aab56e5de88adf6c1ebc9c3ae8da72f88ec2b656fb024eda8d4167a0bc5 ;; \
      arm64) sdk=arm64-linux;  sdk_sha=ae6c1417ea161e54bc54c0a168976af57a0c6e53078857886057a71a0d928646 ;; \
      *) echo "unsupported build architecture ${BUILDARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/wasi-sdk.tar.gz "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_VERSION%%.*}/wasi-sdk-${WASI_SDK_VERSION}-${sdk}.tar.gz"; \
    echo "${sdk_sha}  /tmp/wasi-sdk.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/wasi-sdk; tar -xzf /tmp/wasi-sdk.tar.gz -C /opt/wasi-sdk --strip-components 1; rm /tmp/wasi-sdk.tar.gz; \
    rustup target add wasm32-wasip1
ENV WASI_SDK=/opt/wasi-sdk
WORKDIR /plugin
COPY runtime/wasm/plugin ./
COPY --from=intl-build /opt/prelude ./prelude
RUN --mount=type=cache,id=wasm-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=wasm-plugin-target,target=/plugin/target \
    cargo build --release --locked \
 && cp target/wasm32-wasip1/release/plugin.wasm /opt/plugin-build.wasm \
 && cargo build --release --locked --features intl \
 && cp target/wasm32-wasip1/release/plugin.wasm /opt/plugin-intl-build.wasm

FROM ${DEBIAN_IMAGE} AS app-engines
ARG TARGETARCH
ARG JAVY_VERSION=9.1.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
COPY --from=plugin-build /opt/plugin-build.wasm /opt/plugin-intl-build.wasm /tmp/
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) javy=x86_64-linux; javy_sha=a68b122d48eb3dfc1b801d4e14c39271fde3638243d3272d206e376ac9189e39 ;; \
      arm64) javy=arm-linux;    javy_sha=826962f0e82354cf97d6e928ea36777872bbae76c626e326948e0367c4b55cb5 ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/javy.gz "https://github.com/bytecodealliance/javy/releases/download/v${JAVY_VERSION}/javy-${javy}-v${JAVY_VERSION}.gz"; \
    echo "${javy_sha}  /tmp/javy.gz" | sha256sum -c -; \
    gunzip /tmp/javy.gz; install -m 0755 /tmp/javy /usr/local/bin/javy; \
    mkdir -p /opt/wasm; \
    # The engines modules link against: the plugins built above, made ready
    # by this very Javy (optimized, then initialized with Wizer), so what the
    # build compiles against and what the runner runs are the same files.
    javy init-plugin /tmp/plugin-build.wasm -o /opt/wasm/plugin.wasm; \
    javy init-plugin /tmp/plugin-intl-build.wasm -o /opt/wasm/plugin-intl.wasm; \
    rm /tmp/plugin-build.wasm /tmp/plugin-intl-build.wasm; \
    javy --version

# Debian 13 (trixie), as capture's image: Debian 12 left full security
# support for LTS in mid-2026 (12 Nov 2026).
FROM node:22.23.4-trixie-slim
# Pin npm and replace its affected Undici bundle until npm ships the patch.
RUN npm install --global npm@11.21.1 undici@6.29.1 \
  && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici \
  && mv /usr/local/lib/node_modules/undici /usr/local/lib/node_modules/npm/node_modules/undici \
  && npm cache clean --force

# python3/make/g++ are node-gyp's toolchain: native npm deps (bcrypt et al)
# normally install a prebuilt binding, but node-pre-gyp falls back to
# building from source whenever the prebuilt download misses (new node ABI,
# transient GitHub-releases failure) — and on the slim base that fallback
# died with a raw gyp stack, failing the unit-suite check's `npm ci` for
# any repo with a native dep. The toolchain makes the fallback actually
# work, for the unit-suite one-shot and for agent build turns alike.
# The base image's own packages are upgraded first: the release's image scan
# refuses a fixed advisory left unpatched (OpenSSL CVE-2026-84782, 26 Oct
# 2026), and a cached layer would otherwise keep the old package.
# Bumping BASE_PACKAGES_REFRESHED below re-runs this cached layer so it takes
# Debian's current linux-libc-dev, and the version check fails the build
# loudly if the mirror would still ship anything older than 6.12.122-1
# (audit of 17 Dec 2026), so a stale cached layer cannot quietly keep the
# old package.
# The four krb5 libraries are named for the same reason (audit of 23 Nov 2026:
# 1.21.3-5+deb13u2 or later). The check below fails the build if the mirror
# still ships anything older. libexpat1 is named for the same reason (audit of
# 26 Nov 2026: trixie's 2.7.1-2 or later). openssl, libssl3t64 and
# openssl-provider-legacy are named and checked so this layer rebuilds and
# takes Debian's current OpenSSL instead of a cached one (audit of 5 Dec 2026:
# 3.5.10-1~deb13u1 or later). login.defs and passwd are named and checked the
# same way (audit of 17 Dec 2026: 1:4.17.5-0+deb13u1 or later).
ARG BASE_PACKAGES_REFRESHED=2026-12-17
RUN echo "base packages refreshed: ${BASE_PACKAGES_REFRESHED}" \
  && apt-get update && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
    git curl wget ca-certificates unzip python3 make g++ linux-libc-dev \
    librsvg2-bin \
    libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
    libexpat1 openssl libssl3t64 openssl-provider-legacy \
    login.defs passwd \
  && v="$(dpkg-query -W -f='${Version}' linux-libc-dev)" \
  && { dpkg --compare-versions "$v" ge 6.12.122-1 \
       || { echo "linux-libc-dev $v is older than 6.12.122-1" >&2; exit 1; }; } \
  && v="$(dpkg-query -W -f='${Version}' libexpat1)" \
  && { dpkg --compare-versions "$v" ge 2.7.1-2 \
       || { echo "libexpat1 $v is older than 2.7.1-2" >&2; exit 1; }; } \
  && for p in libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 1.21.3-5+deb13u2 \
         || { echo "$p $v is older than 1.21.3-5+deb13u2" >&2; exit 1; }; \
     done \
  && for p in openssl libssl3t64 openssl-provider-legacy; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 3.5.10-1~deb13u1 \
         || { echo "$p $v is older than 3.5.10-1~deb13u1" >&2; exit 1; }; \
     done \
  && for p in login.defs passwd; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 1:4.17.5-0+deb13u1 \
         || { echo "$p $v is older than 1:4.17.5-0+deb13u1" >&2; exit 1; }; \
     done \
  && rm -rf /var/lib/apt/lists/*

# ── The shots browser's system font (#4087) ────────────────────────────
# The shell asks for Tailwind's font-sans stack (ui-sans-serif, system-ui,
# sans-serif). On a Mac that is San Francisco with real weights; on Debian's
# slim image it fell to a face with no bold weights, so every heading, label and
# button in the before/after shots came out regular, in another typeface.
# fonts-inter ships Inter in every static weight (Thin to Black), and
# fonts-local.conf points system-ui, -apple-system, BlinkMacSystemFont,
# ui-sans-serif and sans-serif at it. Sits before the cache-bust ARG below.
# fontconfig's answer is not proof of what Chromium draws, so the Chromium
# smoke test further down also runs verify-shots-browser-fonts.js.
COPY worker/fonts-local.conf /etc/fonts/local.conf
RUN apt-get update && apt-get install -y --no-install-recommends \
    fontconfig fonts-inter \
  && rm -rf /var/lib/apt/lists/* \
  && fc-cache -f \
  && test "$(fc-match -f '%{family[0]}|%{style[0]}' 'system-ui:weight=205')" = 'Inter|ExtraBold'

# ── Local Postgres for in-loop builds and repository SQL checks ────────
# INLOOP_DATABASE_URL (src/services/in-loop-browser.js) points at
# postgres://postgres:postgres@127.0.0.1:5432/inloop — a server that must
# actually exist INSIDE this container, or every backend app crashes with
# ECONNREFUSED the moment the agent boots it for the in-loop visual
# check. The same server backs repository SQL validation during proposal runs,
# so it deliberately matches production's PostgreSQL 17. Debian 13 ships 17
# itself, with contrib inside it (postgresql-17 provides postgresql-contrib-17,
# for common app extensions like pgcrypto/uuid-ossp), so it comes from
# Debian's own archive and security updates: on Debian 12 it took the
# PostgreSQL project's apt repository. We pre-initialize a node-owned
# data dir at image-build time; both coding runners start it lazily on
# build turns and recreates the `inloop` database fresh each turn, so
# scout/sync-only sessions pay zero runtime cost.
#
# create_main_cluster=false stops the Debian postinst from initializing
# an unused, root-owned "main" cluster — we run our own data dir instead.
# This layer sits BEFORE the CLAUDE_CODE_CACHE_BUST ARG below on purpose,
# so the apt install and initdb stay layer-cached across the daily
# Claude-Code rebuild.
#
# Bumping the date below re-runs this cached layer, which is how an
# audit-driven package upgrade (17.11 → 17.12 today) picks up Debian's
# current 17.x server, client and libpq. The version check fails the build
# loudly if the mirror would still ship anything older than 17.12, so a
# stale cached layer cannot quietly keep the old packages.
ARG POSTGRES_PACKAGES_REFRESHED=2026-11-14
RUN echo "postgres packages refreshed: ${POSTGRES_PACKAGES_REFRESHED}" \
  && mkdir -p /etc/postgresql-common/createcluster.conf.d \
  && echo 'create_main_cluster = false' \
       > /etc/postgresql-common/createcluster.conf.d/no-main-cluster.conf \
  && apt-get update && apt-get install -y --no-install-recommends \
    postgresql-17 postgresql-contrib-17 \
  && for p in libpq5 postgresql-17 postgresql-client-17; do \
       v="$(dpkg-query -W -f='${Version}' "$p")"; \
       dpkg --compare-versions "$v" ge 17.12-0+deb13u1 \
         || { echo "$p $v is older than 17.12-0+deb13u1" >&2; exit 1; }; \
     done \
  && rm -rf /var/lib/apt/lists/*

# Debian keeps the server binaries (pg_ctl/initdb/postgres) off PATH —
# only client tools get pg_wrapper shims. Surface them for both runners and
# for the agent itself (`pg_ctl status`, direct `psql`).
ENV PATH=/usr/lib/postgresql/17/bin:$PATH

# Pre-initialize the throwaway data dir as node (initdb refuses root; the
# permanent USER node switch only happens further down). Trust auth on
# loopback makes the URL's postgres:postgres credentials work verbatim —
# the password is simply never checked, which is fine for a container-
# local, disposable verification DB. Unix sockets go to /tmp (node can't
# write /var/run/postgresql); shared_buffers stays small under the
# worker's 2g --memory limit. The data dir lives on the container fs, NOT
# the ~/.claude volume: it must be throwaway and die with the container.
USER node
RUN initdb -U postgres --auth=trust -D /home/node/pgdata \
  && { \
       echo "listen_addresses = '127.0.0.1'"; \
       echo "port = 5432"; \
       echo "unix_socket_directories = '/tmp'"; \
       echo "shared_buffers = 32MB"; \
     } >> /home/node/pgdata/postgresql.conf
USER root

# ── Codex CLI (codex_openrouter backend; plan.md PR5) ─────────────────
# PINNED (not day-bumped) — bump deliberately. Codex runs non-interactively
# (codex exec --json), through a worker-local request adapter to OpenRouter.
# The user's key is injected per-turn as OPENROUTER_API_KEY into the process
# that needs it. The key is NOT placed in the warm-container bootstrap
# environment (see worker.js buildTurnSecretEnv). There is NO OpenRouter
# platform relay. Codex holds only narrow worker capabilities. Keep the pin
# aligned with the JSONL event shapes src/agents/codex-openrouter.js parses.
ARG CODEX_VERSION=0.146.0
RUN npm install -g @openai/codex@${CODEX_VERSION}

# ── pi and DeepSeek's harness (codex_openrouter backend) ──────────────
# Two more CLIs a bot configuration can name for a stage (bot-configs.js
# recipe.harness). Neither runs unless one does. Both go through
# harness-openrouter-request.js, which keeps the OpenRouter key out of them,
# points them at its own listener and switches their telemetry off; neither
# is given another endpoint. PINNED: keep each aligned with the JSON events
# that file translates. No install script of either, or of anything either
# depends on, runs.
ARG PI_VERSION=1.10.0
RUN npm install -g --ignore-scripts --no-audit --no-fund "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && npm cache clean --force \
  && PI_OFFLINE=1 pi --version
# DeepSeek's harness (dsh). Its release and the three dependencies moved off
# versions with open advisories are in worker/dsh/package.json. It declares
# Node 24 and is run here on the image's own Node 22, the only runtime the
# image policy allows (tests/security-update.test.js): every path the wrapper
# uses was exercised on it, and the last line fails the build if a later pin
# no longer starts. The launcher puts `dsh` on PATH; the process it becomes
# is named by its entry file, which is what worker.js TURN_PROC_RE looks for.
# The LibreOffice it bundles for its office-document tool (about 240 MB) is
# removed: no build opens one, and the rest runs without it. So are the
# desktop-control helpers it ships for Windows and macOS (`native` under
# dsh-cua-animations and dsh-cua-windows: C# and Swift sources and Windows
# .NET binaries). Nothing on Linux loads them, and they name a
# System.Text.Json release with high-severity advisories, which the image
# scan reads from their lockfile and their DLLs and blocks. Its other
# optional packages stay, because its native bindings are among them.
COPY worker/dsh/package.json /opt/dsh/package.json
RUN cd /opt/dsh \
  && npm install --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force \
  && rm -rf /opt/dsh/node_modules/@deepseek-ai/libreoffice-kit-linux-* \
  && rm -rf /opt/dsh/node_modules/@deepseek-ai/dsh-cua-animations/native /opt/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native \
  && printf '%s\n' '#!/bin/sh' 'exec node /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js "$@"' > /usr/local/bin/dsh \
  && chmod 755 /usr/local/bin/dsh \
  && DSH_TELEMETRY_MODE=DISABLED DSH_HOME=/tmp/dsh-version-check dsh --version \
  && rm -rf /tmp/dsh-version-check
RUN npm install -g @modelcontextprotocol/sdk@1.32.2 zod@3.25.76 cross-spawn@7.1.2 \
  && node -e "const fs=require('fs'),path=require('path');const roots=['/usr/local/lib/node_modules/@modelcontextprotocol/sdk','/usr/local/lib/node_modules/cross-spawn'];const found=[];const walk=(dir)=>{if(!fs.existsSync(dir))return;const pkg=path.join(dir,'package.json');if(fs.existsSync(pkg)){try{const j=JSON.parse(fs.readFileSync(pkg,'utf8'));if(j.name==='cross-spawn')found.push({dir:dir,version:j.version});}catch(e){}}const nm=path.join(dir,'node_modules');if(fs.existsSync(nm)){for(const name of fs.readdirSync(nm)){const sub=name.charAt(0)==='@'?fs.readdirSync(path.join(nm,name)).map((n)=>path.join(nm,name,n)):[path.join(nm,name)];for(const s of sub){if(fs.existsSync(s)&&fs.statSync(s).isDirectory())walk(s);}}}};for(const root of roots)walk(root);if(!found.length){console.error('cross-spawn not found under the installed MCP SDK or global modules');process.exit(1);}for(const item of found){const parts=item.version.split('.').map(Number);const ok=parts[0]>7||(parts[0]===7&&parts[1]>=1);console.log('cross-spawn '+item.version+' at '+item.dir+(ok?' (ok)':' (too old)'));if(!ok)process.exitCode=1;}if(process.exitCode)process.exit(process.exitCode);"

# #6536: the sync parse gate transforms .ts/.tsx/.jsx with the esbuild the
# frontend pins, so it works even when the checkout's own packages are not
# installed. worker/sync-parse-check.js uses the checkout's
# frontend/node_modules/esbuild first, then runs this binary as a command
# (built from source in the esbuild-build stage above). No ESBUILD_BINARY_PATH:
# every other esbuild in a turn keeps its own binary.
COPY --from=esbuild-build /out/esbuild /usr/local/bin/esbuild

# ── Optional in-loop browser (build-mode turns only) ───────────────────
# The Playwright MCP server + a matching Chromium give the build-mode
# agent first-class browser_navigate / browser_console / screenshot
# tools, so it can load the app it just edited and catch render/JS
# errors before committing (see app-conventions.md "In-loop browser",
# worker/run-cc.sh, src/services/in-loop-browser.js).
#
# Unlike the Claude Code layer below, the MCP version is PINNED (not
# day-bumped) — bump deliberately. The MCP package bundles its OWN
# `playwright` dependency, and the Chromium revision it launches is tied
# to THAT version — not to any separately-pinned playwright. Installing
# browsers with a standalone playwright pin is exactly what broke #688:
# the image carried chromium-1148 (playwright 1.49.1) while the MCP's
# bundled 1.56-alpha wanted chromium-1194, so every launch failed and
# agents skipped the visual check. So the install step below `cd`s into
# the MCP package directory and runs its package-local playwright CLI:
# the downloaded Chromium revision can never drift from the server that
# launches it, even across MCP pin bumps. `install --with-deps chromium`
# also pulls Chromium's apt runtime deps (runs as root, before the USER
# node switch below). The browser launches LAZILY — only when the agent
# actually calls a browser tool — so turns that never reach for it pay
# no runtime cost; scout/sync never wire the MCP server at all.
# The Chromium is Playwright's own build (Chrome for Testing 160.0.8195.19,
# from the MCP's bundled playwright-core), which the image audit cannot see as
# a distro package; scripts/security-*.js read its version off the image and
# report the Chromium advisories that apply to it.
ARG PLAYWRIGHT_MCP_VERSION=0.0.87
ENV PLAYWRIGHT_BROWSERS_PATH=/home/node/.cache/ms-playwright
RUN npm install -g @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} \
  && cd /usr/local/lib/node_modules/@playwright/mcp \
  && npx playwright install --with-deps chromium \
  && command -v playwright-mcp \
  && playwright-mcp --version
# The MCP's bundled tools are edited so the shots and the in-loop browser
# keep working as they are written for: a screenshot answers with its image
# (and, in a shots run taken at density, saves at device scale), close-ups,
# the settle wait, and an action's answer that carries the page snapshot.
# The patch refuses a version whose code no longer matches;
# verify-shots-browser-mcp.js below proves the result in a real browser.
COPY worker/patch-playwright-mcp.js /usr/local/bin/patch-playwright-mcp.js
RUN node /usr/local/bin/patch-playwright-mcp.js

# Kubernetes resolves an exact Claude Code version for the build and the
# image reuse key. Standalone Docker builds default to latest and refresh
# it daily with the cache-bust argument from ensureWorkerImage(). Keep both
# arguments below the stable tools so CLI updates leave those layers cached,
# and before the worker scripts so script edits can reuse the CLI install.
ARG CLAUDE_CODE_VERSION=latest
ARG CLAUDE_CODE_CACHE_BUST=unset
RUN echo "claude-code ${CLAUDE_CODE_VERSION} cache bust: ${CLAUDE_CODE_CACHE_BUST}" \
  && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && claude --version

# Preserve the pinned Codex CLI's bundled instructions for custom OpenRouter
# models. Regenerate the catalog on a Claude Code refresh as before. Codex
# needs an existing CODEX_HOME outside /tmp to create its PATH helper aliases.
RUN install -d -m 700 /var/lib/usernode-codex-bootstrap \
  && CODEX_HOME=/var/lib/usernode-codex-bootstrap \
       codex debug models --bundled > /usr/local/share/usernode-codex-bundled-models.json \
  && node -e "const c=require('/usr/local/share/usernode-codex-bundled-models.json');if(!Array.isArray(c.models)||!c.models.some(m=>typeof m.base_instructions==='string'&&m.base_instructions.trim()))throw new Error('Codex model catalog has no base instructions')" \
  && chmod 444 /usr/local/share/usernode-codex-bundled-models.json \
  && rm -rf /var/lib/usernode-codex-bootstrap

COPY worker/worker-run.sh   /usr/local/bin/worker-run.sh
COPY worker/run-cc.sh       /usr/local/bin/run-cc.sh
COPY worker/run-codex-agent.sh /usr/local/bin/run-codex-agent.sh
COPY worker/start-react-preview.sh /usr/local/bin/start-react-preview.sh
COPY worker/start-inloop-db.sh /usr/local/bin/start-inloop-db.sh
# Sourced by worker-run.sh and both runners, from their own directory.
COPY worker/session-branch.sh /usr/local/bin/session-branch.sh
# Sourced by both runners: the container's memory for a turn's result line.
COPY worker/memory-fields.sh /usr/local/bin/memory-fields.sh
# #5123: required by both OpenRouter adapters below, from their own directory:
# every request they send denies data collection (no training, no retention).
COPY worker/openrouter-privacy.js /usr/local/bin/openrouter-privacy.js
COPY worker/codex-openrouter-request.js /usr/local/bin/codex-openrouter-request.js
# #3296: the same per-invocation, worker-local adapter for an OpenRouter turn
# that Claude Code runs. It holds that turn's key; claude gets a local token.
COPY worker/claude-openrouter-request.js /usr/local/bin/claude-openrouter-request.js
# The same again for a turn pi or DeepSeek's harness runs: it holds the
# turn's key, and requires the Codex adapter's routing rules and the model
# catalog builder from beside it.
COPY worker/harness-openrouter-request.js /usr/local/bin/harness-openrouter-request.js
# run-cc.sh asks it whether a Homeroom bot turn failed although claude
# exited 0 (DISCARD_FAILED_TURN); the platform reads the same definition.
COPY worker/agent-api-failure.js /usr/local/bin/agent-api-failure.js
# #6536: run-cc.sh's sync mode runs this over a Claude-resolved merge before
# it commits, so no tree that does not parse is ever pushed.
COPY worker/sync-parse-check.js /usr/local/bin/sync-parse-check.js
# The Homeroom bot's build turns (STOP_GUARD=1): run-cc.sh installs it as a
# Claude Code Stop hook that sends the agent back to work when it tries to end
# a turn that has changed nothing.
COPY worker/process-ownership.js /usr/local/bin/process-ownership.js
COPY worker/inloop-app-supervisor.js /usr/local/bin/inloop-app-supervisor.js
COPY worker/build-stop-hook.js /usr/local/bin/build-stop-hook.js
COPY worker/shots-mcp.js /usr/local/bin/shots-mcp.js
COPY worker/visible-changes-mcp.js /usr/local/bin/visible-changes-mcp.js
COPY worker/shots-origin-proxy.js /usr/local/bin/shots-origin-proxy.js
COPY worker/shots-hosted-origins.js /usr/local/bin/shots-hosted-origins.js
# Where the shots browser may go, and which of its screenshots may be
# published: used by the proxy, the browser observer and the shots bridge.
COPY worker/shots-boundary.js /usr/local/bin/shots-boundary.js
# The worker's memory through a shots turn, sampled by the shots proxy.
COPY worker/shots-memory.js /usr/local/bin/shots-memory.js
COPY worker/shots-hosted-app-contract.js /usr/local/bin/shots-hosted-app-contract.js
COPY worker/shots-browser-observer.js /usr/local/bin/shots-browser-observer.js
# The only files a shots page can be handed (the shots bridge's upload_file),
# drawn once into a read-only directory the observer chooses them from.
COPY worker/shots-samples.js /usr/local/bin/shots-samples.js
RUN node /usr/local/bin/shots-samples.js /usr/local/share/usernode/shots-samples
COPY worker/shots-browser-bootstrap.js /usr/local/bin/shots-browser-bootstrap.js
COPY worker/session-bootstrap.js /usr/local/bin/session-bootstrap.js
# The device each shots browser presents as and the density it saves at:
# read by the config writer, the shots bridge and the first pass alike.
COPY worker/shots-device.js /usr/local/bin/shots-device.js
COPY worker/write-shots-mcp-config.js /usr/local/bin/write-shots-mcp-config.js
# The shots' deterministic first pass (run-cc.sh, when the platform switches
# it on): follows each declared change's steps with plain Playwright before
# the model's turn, and leaves to the model whatever it cannot shoot surely.
COPY worker/shots-replay.js /usr/local/bin/shots-replay.js
# #4087: run in every shots page before its scripts (dismisses the install strip).
COPY worker/shots-page-init.js /usr/local/share/usernode/shots-page-init.js
# #2779: the coding agent's read-only Homeroom tools. The config carries no
# secret: the bridge reads its per-turn grant from the environment.
COPY worker/homeroom-read-mcp.js /usr/local/bin/homeroom-read-mcp.js
COPY worker/homeroom-mcp.json /usr/local/share/usernode/homeroom-mcp.json
COPY worker/verify-shots-browser-mcp.js /usr/local/bin/verify-shots-browser-mcp.js
COPY worker/verify-shots-browser-auth.js /usr/local/bin/verify-shots-browser-auth.js
COPY worker/verify-shots-browser-fonts.js /usr/local/bin/verify-shots-browser-fonts.js
COPY worker/classify-codex-resume.js /usr/local/bin/classify-codex-resume.js
COPY worker/build-codex-model-catalog.js /usr/local/bin/build-codex-model-catalog.js
# usernode-issues is read-only: it GETs the platform's internal issues
# endpoints (anonymous public-repo fetch happens platform-side) so Claude
# Code can list the repo's open GitHub issues — or fetch one issue's full
# untruncated body via `usernode-issues <number>` — in both build and
# scout modes. Authenticates with the read-only ISSUES_JWT, never WORKER_JWT.
COPY worker/usernode-issues /usr/local/bin/usernode-issues
# usernode-run-checks runs declared dapp.json assertions against the in-loop
# app before commit. A manifest can configure a loopback-only fixture login
# for protected routes. It drives the pinned Chromium and writes nothing
# back; staging still supplies its own platform-issued capture identity.
COPY worker/usernode-run-checks /usr/local/bin/usernode-run-checks
COPY worker/usernode-run-inloop /usr/local/bin/usernode-run-inloop
# usernode-progress (#4387): the first version's build says what it is
# adding now ("Adding the tier rows"). It only echoes: the platform reads
# the phrase off the command in the turn's stream.
COPY worker/usernode-progress /usr/local/bin/usernode-progress
# usernode-screen (13 Oct 2026): a first version's spec saves its main
# screen first, and the platform draws the app's first look from it while
# the spec goes on (services/first-version-screens.js). It only writes the
# screen under /tmp/usernode-screens; nothing is sent from it.
COPY worker/usernode-screen /usr/local/bin/usernode-screen
# usernode-image (Homeroom bot parity, P8): a build makes a picture for the
# app on the bot's picture model, paid from whoever pays for the build, or
# saves one a request links; written into the working tree. Build mode only
# (WORKER_JWT); the platform makes, bills and checks it.
COPY worker/usernode-image /usr/local/bin/usernode-image
# usernode-file (#7136): a build saves a file its request carries into the
# working tree (usernode-issues <number> lists them with their ids). Build
# mode only (WORKER_JWT); it writes nothing outside the working tree.
COPY worker/usernode-file /usr/local/bin/usernode-file
# usernode-debug (#616) is read-only production debugging for ADMIN
# sessions on the self-edit app. It calls the platform's prod-debug
# internal API (deny-listed read-only SQL role, allowlisted container
# logs/status) with PROD_DEBUG_JWT — an env var the platform injects
# ONLY into eligible turns, and whose claims are re-verified against the
# DB on every call. In every other session the script is present but
# inert (no JWT). No DB credential or docker access ever enters this
# container.
COPY worker/usernode-debug /usr/local/bin/usernode-debug
# `.claude` must exist (owned by node) in the image so that when we mount a
# named volume at that path for persistent CC sessions, Docker initialises the
# volume with node ownership instead of defaulting to root.
RUN chmod +x /usr/local/bin/worker-run.sh \
              /usr/local/bin/run-cc.sh \
              /usr/local/bin/run-codex-agent.sh \
              /usr/local/bin/start-inloop-db.sh \
              /usr/local/bin/shots-mcp.js \
              /usr/local/bin/visible-changes-mcp.js \
              /usr/local/bin/shots-origin-proxy.js \
              /usr/local/bin/shots-browser-observer.js \
              /usr/local/bin/shots-browser-bootstrap.js \
              /usr/local/bin/write-shots-mcp-config.js \
              /usr/local/bin/shots-replay.js \
              /usr/local/bin/homeroom-read-mcp.js \
              /usr/local/bin/usernode-issues \
              /usr/local/bin/usernode-run-checks \
              /usr/local/bin/usernode-run-inloop \
              /usr/local/bin/usernode-debug \
              /usr/local/bin/usernode-progress \
              /usr/local/bin/usernode-screen \
              /usr/local/bin/usernode-image \
              /usr/local/bin/usernode-file \
  && mkdir -p /home/node/workspace /home/node/.claude \
  && chown -R node:node /home/node

# Install the app CLI outside the author's checkout, with the tools and
# frontend assets it reads at runtime. No per-project npm install is needed.
WORKDIR /opt/homeroom
COPY package.json package-lock.json ./
COPY vendor/decode-uri-component ./vendor/decode-uri-component
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/framework2/starter/files/package.json src/framework2/starter/files/package-lock.json /opt/homeroom/react-toolchain/
RUN cd /opt/homeroom/react-toolchain && npm ci --include=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
ENV HOMEROOM_REACT_TOOLCHAIN=/opt/homeroom/react-toolchain
COPY src ./src
COPY .agents/hooks ./.agents/hooks
COPY public/usernode-bridge ./public/usernode-bridge
COPY public/usernode-native ./public/usernode-native
COPY public/usernode-tailwind ./public/usernode-tailwind
COPY tools/social-vibecoding ./tools/social-vibecoding
COPY --from=app-services /usr/local/bin/wasm-data /usr/local/bin/wasm-tables /usr/local/bin/wasm-runner /opt/homeroom/bin/
COPY --from=app-engines /opt/wasm/plugin.wasm /opt/wasm/plugin-intl.wasm /opt/homeroom/bin/
COPY --from=esbuild-build /out/runner/esbuild /opt/homeroom/bin/esbuild
COPY runtime/wasm/guest /opt/homeroom/bin/guest
ENV HOMEROOM_WASM_BIN_DIR=/opt/homeroom/bin
RUN ln -s /opt/homeroom/tools/social-vibecoding /usr/local/bin/social-vibecoding


USER node
WORKDIR /home/node/workspace

# The platform repository's session-start freshness check
# (.agents/hooks/upstream-drift.js) is for agents that pick their own base.
# The harness fixes a hosted turn's base commit, so the notice would only be
# noise here, and the ls-remote a delay on every turn.
ENV SOCIAL_VIBECODING_DRIFT_CHECK=off

# Build-time smoke test: launch the MCP's bundled Chromium headless (as
# node, same channel + sandbox setting + SwiftShader flags worker-run.sh seeds),
# get a software WebGL context in a page, and close it. A future MCP pin bump that reintroduces a channel/revision mismatch
# — the failure mode behind #688 — fails the image build loudly here,
# instead of silently degrading every build turn to "skipped the
# screenshot check". Then (#4087) the same Chromium renders the shell's font
# stack, and bare system-ui, at weights 400/650/700/800 and must report Inter
# Regular/Bold/Bold/ExtraBold through CDP CSS.getPlatformFontsForNode.
RUN cd /usr/local/lib/node_modules/@playwright/mcp \
  && node -e "require('playwright').chromium.launch({channel:'chromium',headless:true,chromiumSandbox:false,args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']}).then(async(b)=>{const p=await b.newPage();if(!(await p.evaluate(()=>!!document.createElement('canvas').getContext('webgl'))))throw new Error('no WebGL context');await b.close();}).catch(e=>{console.error(e);process.exit(1);})" \
  && node /usr/local/bin/verify-shots-browser-fonts.js

# Validate the actual shots MCP config against the installed package.
# This catches a missing/renamed command, rejected CLI flags, or failed
# Chromium startup through the actual MCP tool before deploy.
RUN node /usr/local/bin/verify-shots-browser-mcp.js
RUN node /usr/local/bin/verify-shots-browser-auth.js

# Exercise the packaged CLI, with a server function, as the build agent with a
# throwaway copy of its database. The worker image keeps its original, stopped cluster.
RUN set -eu; tmp=$(mktemp -d); cp -R /home/node/pgdata "$tmp/pgdata"; \
    INLOOP_PGDATA="$tmp/pgdata" start-inloop-db.sh; \
    node -e 'const fs = require("node:fs"), path = require("node:path"); for (const file of require("/opt/homeroom/src/framework2/starter").starterFiles()) { const dest = path.join(process.argv[1], file.path); fs.mkdirSync(path.dirname(dest), {recursive: true}); fs.writeFileSync(dest, file.content); }' "$tmp/project"; \
    printf '%s\n' "import { serverFunction } from 'homeroom/server';" \
      "export const twice = serverFunction({ input: { n: 'int' }, async run({ n }, { db }) { const { rows } = await db.query('SELECT \$1 * 2 AS n', [n]); return rows[0].n; } });" \
      > "$tmp/project/src/twice.server.ts"; \
    printf '%s\n' "import { test } from 'node:test';" "import assert from 'node:assert/strict';" "import { as } from 'homeroom/test';" \
      "test('a server function runs', async () => assert.equal(await as('ana').call('twice', { n: 21 }), 42));" \
      > "$tmp/project/tests/twice.test.js"; \
    INLOOP_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/inloop social-vibecoding app test "$tmp/project"; \
    (cd "$tmp/project"; export INLOOP_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/inloop INLOOP_PORT=3100; \
     . /usr/local/bin/start-react-preview.sh; \
     curl -fsS "http://127.0.0.1:$INLOOP_PORT/" | grep -q 'name="usernode-api-version"'); \
    pg_ctl -D "$tmp/pgdata" -w stop; rm -rf "$tmp"


# The worker is "warm-by-default": MODE=warm clones the repo + restores
# CC config + sleeps forever, and the host drives per-turn work via
# `docker exec /usr/local/bin/run-cc.sh`. Each per-exec invocation runs
# `claude --print` (build or scout), commits, pushes, and emits the
# usual __USERNODE_RESULT__ marker on its own stdout (read directly by
# the host's docker-exec child, not via `docker logs`).
#
# Setting MODE=build|scout on `docker run` keeps the legacy single-shot
# path alive (clone → CC → commit → push → exit) for rollback safety.
#
# Bootstrap env via -e on `docker run`:
#   CLONE_URL          plain HTTPS, no embedded token (public repos only)
#   BRANCH             session's canonical dev branch
#   SESSION_ID         used in the platform API URL
#   PLATFORM_URL       internal endpoint of the platform server
# Per-exec env via -e on `docker exec`:
#   PROMPT_FILE, MODE, MODEL, COMMIT_MSG, CLAUDE_RESUME_SESSION_ID,
#   SESSION_ID, PLATFORM_URL, plus only the turn's required secrets:
#   ANTHROPIC_API_KEY, ISSUES_JWT, optional PROD_DEBUG_JWT, and
#   WORKER_JWT for mutation-capable modes. Scout receives no general
#   worker:session token under any alias.
# (The dispatch prompt itself is materialized into the CC volume at
# PROMPT_FILE before the exec — it must never ride argv/env, which Linux
# caps at 128 KiB per string. See run-cc.sh / worker.js writeTurnPrompt.)
CMD ["/usr/local/bin/worker-run.sh"]
