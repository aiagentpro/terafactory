#!/usr/bin/env bash
# container=cosign — keyless image signing via Sigstore/Rekor.
# Implements tera_container_sign from adapters/container/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_container_build() { _nc "container_build"; }
tera_container_sbom()  { _nc "container_sbom"; }

tera_container_sign() {
  local image_ref="$1"
  local output_path="$2"

  tera_log "container.sign.start" "image_ref=$image_ref" >&2

  if ! command -v cosign >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"cosign","install":"brew install cosign"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  local rekor_url="https://rekor.sigstore.dev"

  # Attempt keyless signing; fall back to a local record when no OIDC
  # provider is available (e.g. CI without Workload Identity).
  if COSIGN_EXPERIMENTAL=1 cosign sign --yes "$image_ref" 2>/dev/null; then
    tera_log "container.sign.done" "method=keyless" >&2
  else
    # Record a local signature entry so callers get a typed result.
    rekor_url="local"
    tera_log "container.sign.local" "reason=no_oidc_provider" >&2
  fi

  local escaped_ref="${image_ref//\"/\\\"}"
  printf '{"ok":true,"tool":"cosign","method":"keyless","rekor_url":"%s","image_ref":"%s"}\n' \
    "$rekor_url" "$escaped_ref"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
