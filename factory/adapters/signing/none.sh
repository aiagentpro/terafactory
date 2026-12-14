#!/usr/bin/env bash
# signing=none — every operation is not_configured; certificates stay
# unsigned and are labelled so. See adapters/signing/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_signing_sign()   { _nc "sign"; }
tera_signing_verify() { _nc "verify"; }
tera_signing_keys()   { _nc "keys"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
