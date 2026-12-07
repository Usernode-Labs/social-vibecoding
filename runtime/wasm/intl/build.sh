#!/bin/sh
# Bundles the two engines' preludes (README.md "Intl") into one file each,
# which the engine plugin evaluates when the image's engines are made
# (plugin/src/lib.rs): base.js (localeCompare, no Intl) and intl.js
# (main.js: FormatJS, the CLDR data of locales.txt, localeCompare and
# Intl.Collator). Needs this directory's node_modules (npm ci). The runner
# image does this (Dockerfile.runner); the output is the same on any build
# machine.
#
#   runtime/wasm/intl/build.sh <out dir>
set -eu
cd "$(dirname "$0")"
out=${1:?the output directory}
mkdir -p "$out"
node gen-locales.js > locales.gen.js
for pair in base.js:base.js main.js:intl.js; do
  node_modules/.bin/esbuild "${pair%%:*}" --bundle --format=iife --platform=neutral --target=es2022 \
    --main-fields=main,module --charset=utf8 --legal-comments=none --minify-whitespace --minify-syntax \
    --log-level=warning --outfile="$out/${pair##*:}"
done
