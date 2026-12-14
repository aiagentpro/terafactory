#!/usr/bin/env bash
# db=none — stub for projects that do not configure a database migration tool.
# See adapters/db/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_db_migrate_lint()  { _nc "migrate_lint"; }
tera_db_migrate_plan()  { _nc "migrate_plan"; }
tera_db_migrate_apply() { _nc "migrate_apply"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
