#!/usr/bin/env bash
# container=docker — image build, SBOM, and signing via plain Docker + Syft + Cosign.
# Implements tera_container_build, tera_container_sbom, tera_container_sign
# from adapters/container/CONTRACT.md.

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

  docker build \
    --tag "$image_tag" \
    --iidfile "$iid_file" \
    "$context_path" 2>/dev/null

  local image_id=""
  if [ -f "$iid_file" ]; then
    image_id=$(cat "$iid_file")
    rm -f "$iid_file"
  fi

  local escaped_id="${image_id//\"/\\\"}"
  local escaped_tag="${image_tag//\"/\\\"}"

  printf '{"image_id":"%s","image_tag":"%s"}\n' "$escaped_id" "$escaped_tag" \
    | tera_atomic_write "$output_path"

  tera_log "container.build.done" "image_id=$image_id" >&2

  printf '{"ok":true,"tool":"docker","image_id":"%s","image_tag":"%s","output_path":"%s"}\n' \
    "$escaped_id" "$escaped_tag" "$output_path"
}

tera_container_sbom() {
  local image_ref="$1"
  local output_path="$2"

  tera_log "container.sbom.start" "image=$image_ref" >&2

  if ! command -v syft >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"syft","install":"brew install syft"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  syft "$image_ref" -o cyclonedx-json="$output_path" 2>/dev/null

  tera_log "container.sbom.done" "path=$output_path" >&2

  local escaped_ref="${image_ref//\"/\\\"}"
  local escaped_path="${output_path//\"/\\\"}"

  printf '{"ok":true,"tool":"syft","format":"cyclonedx","image_ref":"%s","sbom_path":"%s"}\n' \
    "$escaped_ref" "$escaped_path"
}

tera_container_sign() {
  local image_ref="$1"
  local output_path="$2"

  tera_log "container.sign.start" "image=$image_ref" >&2

  if ! command -v cosign >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"cosign","install":"brew install cosign"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  local rekor_url
  rekor_url=$(cosign sign --yes "$image_ref" 2>&1 | grep -oE 'https://rekor[^ ]+' | tail -1 || true)

  local escaped_ref="${image_ref//\"/\\\"}"
  local escaped_rekor="${rekor_url//\"/\\\"}"

  printf '{"rekor_url":"%s","image_ref":"%s"}\n' "$escaped_rekor" "$escaped_ref" \
    | tera_atomic_write "$output_path"

  tera_log "container.sign.done" "rekor=$rekor_url" >&2

  printf '{"ok":true,"tool":"cosign","method":"sigstore-keyless","image_ref":"%s","rekor_url":"%s"}\n' \
    "$escaped_ref" "$escaped_rekor"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
