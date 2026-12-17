#!/usr/bin/env bash
# Put everything the Team Server image builds from into one build context: the
# Dockerfile, the packed release with its floor, the scanners' lockfiles and the
# repository's source for the dev target. Read by factory/server/build.compose.yaml.
#
# Usage: scripts/image-context.sh <ctx>   (<ctx> must not exist or be empty)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CTX="${1:?usage: image-context.sh <build context dir>}"
cd "$REPO_ROOT"

if [ -d "$CTX" ] && [ -n "$(ls -A "$CTX")" ]; then
  printf 'image-context: %s is not empty\n' "$CTX" >&2
  exit 1
fi
mkdir -p "$CTX/src"
CTX="$(cd "$CTX" && pwd)"

npm run --silent build:floor:open >/dev/null
npm pack --ignore-scripts --pack-destination "$CTX" >/dev/null 2>&1
cp -R factory/server/scanners "$CTX/scanners"
cp factory/server/Dockerfile "$CTX/Dockerfile"
# Source for the dev target only; build outputs and dependencies stay out.
tar --exclude=./node_modules --exclude=./.git --exclude=./factory/floor -cf - . | tar -xf - -C "$CTX/src"
printf 'image-context: %s\n' "$CTX"
