#!/usr/bin/env bash
# Read keys out of agentic.config.yaml without depending on jq/yq beyond
# what's commonly available. Falls back to Python (always available on
# any system that runs terafactory) when yq is absent.
#
# Usage: tera_config_get <dotted.key.path> [default]
# Example: tera_config_get project.tracker none

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

tera_config_path() {
  local root
  root=$(tera_root) || return 1
  printf '%s\n' "$root/agentic.config.yaml"
}

tera_config_get() {
  local key="$1"
  local default="${2:-}"
  local config
  config=$(tera_config_path) || return 1

  if [ ! -f "$config" ]; then
    if [ -n "$default" ]; then
      printf '%s\n' "$default"
      return 0
    fi
    return 1
  fi

  python3 - "$config" "$key" "$default" <<'PY'
import sys
import yaml

config_path, key, default = sys.argv[1], sys.argv[2], sys.argv[3]
with open(config_path) as f:
    data = yaml.safe_load(f) or {}

current = data
for part in key.split("."):
    if not isinstance(current, dict) or part not in current:
        if default:
            print(default)
        sys.exit(0)
    current = current[part]

if isinstance(current, (str, int, float, bool)):
    print(current)
elif current is None:
    if default:
        print(default)
else:
    # For nested objects / lists, emit YAML.
    print(yaml.safe_dump(current, default_flow_style=False).strip())
PY
}
