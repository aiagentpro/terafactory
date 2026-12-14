#!/usr/bin/env bash
# review=none — stub for projects that configure no model reviewer.
# See adapters/review/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

tera_review_run() { printf '{"ok":false,"reason":"not_configured","operation":"run"}\n'; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
