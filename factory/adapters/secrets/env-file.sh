#!/usr/bin/env bash
# secrets=env-file — reads from .env or .env.<environment>. Never outputs
# secret values. Principle B.

set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_load_env_file() {
  local file="$1"
  if [ ! -f "$file" ]; then
    return 0
  fi
  set -a
  # shellcheck disable=SC1090
  . "$file"
  set +a
}

tera_secrets_load() {
  local name="$1"
  local root
  root=$(tera_root)
  _load_env_file "$root/.env"
  if [ -n "${TERA_TARGET_ENV:-}" ]; then
    _load_env_file "$root/.env.$TERA_TARGET_ENV"
  fi
  if [ -z "${!name:-}" ]; then
    printf '{"ok":false,"reason":"missing","name":"%s"}\n' "$name"
    return 1
  fi
  # Export but never echo the value.
  export "${name?}"
  printf '{"ok":true,"name":"%s"}\n' "$name"
}

tera_secrets_check() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    printf '{"ok":false,"name":"%s"}\n' "$name"
    return 1
  fi
  printf '{"ok":true,"name":"%s"}\n' "$name"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
