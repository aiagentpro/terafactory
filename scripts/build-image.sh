#!/usr/bin/env bash
# Build the Team Server image on this machine from
# factory/server/build.compose.yaml, for this machine's own architecture.
#
# Usage: npm run image:build [-- base|app|dev ...]   (default: app, tagged terafactory-server:local)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
[ $# -gt 0 ] || set -- app
ctx="$(mktemp -d)"
trap 'rm -rf "$ctx"' EXIT
bash scripts/image-context.sh "$ctx" >/dev/null
revision="$(git rev-parse HEAD 2>/dev/null || echo uncommitted)"
TERA_IMAGE_CONTEXT="$ctx" TERA_IMAGE_REVISION="$revision" \
  docker compose -f factory/server/build.compose.yaml build "$@"
