#!/usr/bin/env bash
# test=none — stub for projects that do not configure a test runner.
# See adapters/test/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_test_e2e_run()      { _nc "e2e_run"; }
tera_test_contract_run() { _nc "contract_run"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
