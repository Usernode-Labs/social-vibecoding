#!/bin/sh
# Bundles the stylesheet guest (main.js) into one file for Javy: Tailwind,
# its CLI's plugins, and Node's modules pointed at shims/. Needs this
# directory's node_modules (npm ci). The runner image does this
# (Dockerfile.runner), then compiles the file with Javy against the plugin.
#
#   runtime/wasm/stylesheet/build.sh <out.js>
set -eu
cd "$(dirname "$0")"
out=${1:?the output file}
set -- main.js --bundle --format=iife --platform=neutral --target=es2020 \
  --supported:async-await=false --supported:async-generator=false --supported:for-await=false --supported:top-level-await=false \
  --main-fields=main,module --loader:.css=text --charset=utf8 --legal-comments=none --minify-syntax --log-level=warning \
  '--define:__dirname="/tailwindcss/lib"' '--define:__filename="/tailwindcss/lib/index.js"' --define:global=globalThis \
  --inject:./shims/process.js
# No event loop in the plugin: the async-await flags above make async functions
# generators over promise.js's Promise. __dirname is where Tailwind reads its
# preflight (compiler.js's OWN). Node's modules:
for m in fs:./shims/fs.js path:path-browserify os:./shims/os.js url:./shims/url.js util:./shims/util.js crypto:./shims/crypto.js; do
  set -- "$@" "--alias:${m%%:*}=${m#*:}" "--alias:node:${m%%:*}=${m#*:}"
done
for m in assert buffer child_process constants events http https inspector module net perf_hooks process readline stream tty v8 vm worker_threads zlib; do
  set -- "$@" "--alias:$m=./shims/empty.js" "--alias:node:$m=./shims/empty.js"
done
# Tailwind's own loader of config files: the runner bundles the config (compiler.js evaluates it).
set -- "$@" --alias:jiti=./shims/empty.js --alias:jiti/dist/babel.js=./shims/empty.js --alias:sucrase=./shims/empty.js
exec node_modules/.bin/esbuild "$@" --outfile="$out"
