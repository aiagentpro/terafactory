#!/usr/bin/env bash
# container=none — stub for projects that do not configure container tooling.
# See adapters/container/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_container_build() { _nc "container_build"; }
tera_container_sbom()  { _nc "container_sbom"; }
tera_container_sign()  { _nc "container_sign"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
