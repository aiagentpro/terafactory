#!/usr/bin/env bash
# container=syft — SBOM generation in CycloneDX format.
# Implements tera_container_sbom from adapters/container/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_container_build() { _nc "container_build"; }

tera_container_sbom() {
  local image_ref="$1"
  local output_path="$2"

  tera_log "container.sbom.start" "image_ref=$image_ref" "output=$output_path" >&2

  if ! command -v syft >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"syft","install":"brew install syft"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  syft "$image_ref" --output cyclonedx-json --file "$output_path" 2>/dev/null

  tera_log "container.sbom.done" "output=$output_path" >&2

  printf '{"ok":true,"tool":"syft","format":"cyclonedx-json","output_path":"%s"}\n' "$output_path"
}

tera_container_sign()  { _nc "container_sign"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
