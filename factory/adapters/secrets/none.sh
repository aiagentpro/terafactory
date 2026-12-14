#!/usr/bin/env bash
# secrets=none — all operations return not_configured.
# Use when no secrets manager is wired; callers treat not_configured as a
# skip (env vars must be pre-set in the process environment instead).
#
# See adapters/secrets/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_secrets_load()  { _nc "secrets_load"; }
tera_secrets_check() { _nc "secrets_check"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
