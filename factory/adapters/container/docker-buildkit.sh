#!/usr/bin/env bash
# container=docker-buildkit — image build via Docker BuildKit.
# Implements tera_container_build from adapters/container/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_container_build() {
  local context_path="$1"
  local image_tag="$2"
  local output_path="$3"

  tera_log "container.build.start" "context=$context_path" "tag=$image_tag" >&2

  if ! command -v docker >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"docker","install":"https://docs.docker.com/get-docker/"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  local iid_file="${output_path}.iid"

  DOCKER_BUILDKIT=1 docker build \
    --tag "$image_tag" \
    --iidfile "$iid_file" \
    "$context_path" 2>/dev/null

  local image_id=""
  if [ -f "$iid_file" ]; then
    image_id=$(cat "$iid_file")
    rm -f "$iid_file"
  fi

  # Escape for JSON.
  local escaped_id="${image_id//\"/\\\"}"
  local escaped_tag="${image_tag//\"/\\\"}"

  printf '{"image_id":"%s","image_tag":"%s"}\n' "$escaped_id" "$escaped_tag" \
    | tera_atomic_write "$output_path"

  tera_log "container.build.done" "image_id=$image_id" >&2

  printf '{"ok":true,"tool":"docker","image_id":"%s","image_tag":"%s","output_path":"%s"}\n' \
    "$escaped_id" "$escaped_tag" "$output_path"
}

tera_container_sbom()  { _nc "container_sbom"; }
tera_container_sign()  { _nc "container_sign"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
