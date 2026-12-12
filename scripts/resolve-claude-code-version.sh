#!/bin/bash
set -euo pipefail

# Read the public latest tag directly. The release plan needs no npm install.
version="$(curl --fail --silent --show-error --retry 2 --max-time 15 \
  'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest' |
  jq -er 'select(.name == "@anthropic-ai/claude-code") | .version | strings')"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  printf 'Invalid Claude Code version from npm: %s\n' "$version" >&2
  exit 1
fi
printf '%s\n' "$version"
