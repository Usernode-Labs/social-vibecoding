#!/bin/bash
# Called in a disposable checkout of main. Only replace ordinary frontend
# inputs. The runner, Dockerfile, ignore rules, tooling and locks stay on main.
set -euo pipefail
[[ "$1" =~ ^[a-f0-9]{40}$ ]]
# Read the raw commit because a depth-one fetch hides parents from rev-list.
parents="$(git cat-file commit FETCH_HEAD | sed -n '/^$/q; s/^parent //p')"
[[ "$parents" == "$(git rev-parse HEAD)"$'\n'"$1" ]] || exit 0

inputs=(frontend/src frontend/@ frontend/locales public styles)
# Skip a candidate with changes outside the selected inputs that affect the
# recipe. BuildKit independently checks every COPY and RUN on release.
if ! git diff --quiet HEAD FETCH_HEAD -- Dockerfile.kubernetes Dockerfile.kubernetes.dockerignore \
    .dockerignore frontend scripts/shell-stamp.js scripts/language-packs.js \
    scripts/build-tailwind.js scripts/minify-legacy-assets.js tailwind.config.js \
    src/services/{countries,artifact-policy,work-stages}.json \
    ':(exclude)frontend/src' ':(exclude)frontend/@' ':(exclude)frontend/locales'; then
  exit 0
fi
git diff --quiet HEAD FETCH_HEAD -- "${inputs[@]}" && exit 0
# No symlinks, gitlinks, hidden files or paths with control characters.
entries="$(git -c core.quotePath=true ls-tree -r FETCH_HEAD -- "${inputs[@]}")"
while IFS=$'\t' read -r meta file; do
  [[ "$meta" =~ ^100(644|755)\ blob\ [a-f0-9]{40}$ && "$file" != \"* && "$file" != */.* ]] || exit 0
done <<< "$entries"
git restore --source=FETCH_HEAD --worktree -- "${inputs[@]}"
echo 'warm=true' >> "$GITHUB_OUTPUT"
