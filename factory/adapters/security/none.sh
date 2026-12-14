#!/usr/bin/env bash
# security=none — stub for projects that do not configure a security scanner.
# See adapters/security/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_security_sast_scan()    { _nc "sast_scan"; }
tera_security_secrets_scan() { _nc "secrets_scan"; }
tera_security_deps_scan()    { _nc "deps_scan"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
