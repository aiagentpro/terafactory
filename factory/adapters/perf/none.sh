#!/usr/bin/env bash
# perf=none — stub for projects that do not configure a performance runner.
# See adapters/perf/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_perf_smoke_run() { _nc "smoke_run"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
