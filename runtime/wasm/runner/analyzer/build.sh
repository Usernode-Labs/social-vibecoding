#!/bin/sh
# Bundles the functions guard (main.js) and acorn into one file for Javy.
# Needs this directory's node_modules (npm ci). The runner image does this
# (Dockerfile.runner), then compiles the file with Javy against the plugin.
#
#   runtime/wasm/runner/analyzer/build.sh <out.js>
set -eu
cd "$(dirname "$0")"
out=${1:?the output file}
exec node_modules/.bin/esbuild main.js --bundle --format=iife --platform=neutral --target=es2020 \
  --main-fields=main,module --charset=utf8 --legal-comments=none --minify-syntax --log-level=warning --outfile="$out"
