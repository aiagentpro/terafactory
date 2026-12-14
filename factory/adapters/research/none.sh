#!/usr/bin/env bash
# research=none — stub for projects that do not configure a research provider.
# See adapters/research/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_research_fetch()  { _nc "research_fetch"; }
tera_research_search() { _nc "research_search"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
