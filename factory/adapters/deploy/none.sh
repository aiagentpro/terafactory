#!/usr/bin/env bash
# deploy=none — all operations return not_configured.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_deploy_health_check()    { _nc "health_check"; }
tera_deploy_get_env_vars()    { _nc "get_env_vars"; }
tera_deploy_get_latest_sha()  { _nc "get_latest_sha"; }
tera_deploy_get_current_sha() { _nc "get_current_sha"; }
tera_deploy_promote()         { _nc "promote"; }
tera_deploy_rollback()        { _nc "rollback"; }
tera_deploy_logs()            { _nc "logs"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
