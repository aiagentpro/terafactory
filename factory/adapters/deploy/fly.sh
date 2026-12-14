#!/usr/bin/env bash
# deploy=fly — wraps the `flyctl` CLI for all deploy operations.
#
# Required env vars:
#   FLY_API_TOKEN  — Fly.io API token (never logged)
#   FLY_APP_NAME   — Fly.io app name (maps to agentic.config.yaml project name)
#
# Optional env vars:
#   FLY_ORG  — Fly.io org slug (defaults to personal)
#
# See adapters/deploy/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_fly_check_env() {
  local op="$1"
  if ! command -v flyctl >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"flyctl_not_found","operation":"%s"}\n' "$op"
    return 1
  fi
  for var in FLY_API_TOKEN FLY_APP_NAME; do
    if [ -z "${!var:-}" ]; then
      printf '{"ok":false,"reason":"env_not_set","var":"%s","operation":"%s"}\n' "$var" "$op"
      return 1
    fi
  done
  return 0
}

# _fly_app <env>
# Resolves the Fly app name for the given environment. Conventions:
#   production  → $FLY_APP_NAME
#   staging     → ${FLY_APP_NAME}-staging
#   preview     → ${FLY_APP_NAME}-preview
_fly_app() {
  local env="$1"
  case "$env" in
    production|prod) printf '%s' "$FLY_APP_NAME" ;;
    *)               printf '%s-%s' "$FLY_APP_NAME" "$env" ;;
  esac
}

# tera_deploy_health_check <env>
tera_deploy_health_check() {
  local env="$1"
  _fly_check_env "health_check" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.health_check" "env=$env" "app=$app" >&2

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl status --app "$app" --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_status_failed","detail":"%s","operation":"health_check"}\n' "$escaped"
    return 1
  fi

  local status
  status=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('Status','unknown'))" 2>/dev/null || printf 'unknown')

  local healthy
  if [ "$status" = "running" ]; then
    healthy="true"
  else
    healthy="false"
  fi

  printf '{"ok":true,"operation":"health_check","env":"%s","app":"%s","status":"%s","healthy":%s}\n' \
    "$env" "$app" "$status" "$healthy"
}

# tera_deploy_get_env_vars <env>
# Returns env var names only — never values (principle B).
tera_deploy_get_env_vars() {
  local env="$1"
  _fly_check_env "get_env_vars" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.get_env_vars" "env=$env" "app=$app" >&2

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl secrets list --app "$app" --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_secrets_list_failed","detail":"%s","operation":"get_env_vars"}\n' "$escaped"
    return 1
  fi

  local names
  names=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
# data is a list of {Name: ..., Digest: ..., CreatedAt: ...}
print(json.dumps([{'name': s['Name']} for s in data]))
" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"get_env_vars","env":"%s","vars":%s}\n' "$env" "$names"
}

# tera_deploy_get_latest_sha <env>
tera_deploy_get_latest_sha() {
  local env="$1"
  _fly_check_env "get_latest_sha" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.get_latest_sha" "env=$env" "app=$app" >&2

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl releases --app "$app" --json --limit 1 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_releases_failed","detail":"%s","operation":"get_latest_sha"}\n' "$escaped"
    return 1
  fi

  local sha
  sha=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
releases = data if isinstance(data, list) else data.get('releases', [])
if releases:
    r = releases[0]
    print(r.get('SourceVersion', r.get('Version', '')))
else:
    print('')
" 2>/dev/null || printf '')

  if [ -z "$sha" ]; then
    printf '{"ok":false,"reason":"no_release_found","env":"%s","operation":"get_latest_sha"}\n' "$env"
    return 1
  fi

  printf '{"ok":true,"operation":"get_latest_sha","env":"%s","sha":"%s"}\n' "$env" "$sha"
}

# tera_deploy_get_current_sha <env>
# Returns the git SHA currently running on the app's machines (active version).
# Uses `flyctl status` rather than `flyctl releases` to get the live state.
tera_deploy_get_current_sha() {
  local env="$1"
  _fly_check_env "get_current_sha" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.get_current_sha" "env=$env" "app=$app" >&2

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl status --app "$app" --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_status_failed","detail":"%s","operation":"get_current_sha"}\n' "$escaped"
    return 1
  fi

  local sha
  sha=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
# flyctl status returns {Allocations: [{LatestVersion: true, Version: N}]}
# The image label/source version is in DeployedAppConfig or ImageDetails.
image = data.get('ImageDetails', {}) or {}
sha = image.get('SourceVersion', '') or data.get('Version', '')
print(sha)
" 2>/dev/null || printf '')

  if [ -z "$sha" ]; then
    printf '{"ok":false,"reason":"no_active_version","env":"%s","operation":"get_current_sha"}\n' "$env"
    return 1
  fi

  printf '{"ok":true,"operation":"get_current_sha","env":"%s","sha":"%s"}\n' "$env" "$sha"
}

# tera_deploy_promote <from_env> <to_env>
# Fly.io does not have a native promote concept; we deploy the same image
# from the from_env release to the to_env app.
tera_deploy_promote() {
  local from_env="$1"
  local to_env="$2"
  _fly_check_env "promote" || return 1

  local from_app to_app
  from_app=$(_fly_app "$from_env")
  to_app=$(_fly_app "$to_env")

  tera_log "deploy.promote" "from=$from_env" "to=$to_env" >&2

  # Get the image from the source app's latest release.
  local releases_raw
  if ! releases_raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl releases --app "$from_app" --json --limit 1 2>&1); then
    local escaped; escaped=$(tera_json_escape "$releases_raw")
    printf '{"ok":false,"reason":"flyctl_releases_failed","detail":"%s","operation":"promote"}\n' "$escaped"
    return 1
  fi

  local image_ref
  image_ref=$(printf '%s' "$releases_raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
releases = data if isinstance(data, list) else data.get('releases', [])
if releases:
    print(releases[0].get('ImageRef', ''))
else:
    print('')
" 2>/dev/null || printf '')

  if [ -z "$image_ref" ]; then
    printf '{"ok":false,"reason":"no_image_ref_found","from_env":"%s","operation":"promote"}\n' "$from_env"
    return 1
  fi

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl deploy \
      --app "$to_app" \
      --image "$image_ref" \
      --yes \
      --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_deploy_failed","detail":"%s","operation":"promote"}\n' "$escaped"
    return 1
  fi

  tera_log "deploy.promote.ok" "from=$from_env" "to=$to_env" >&2
  printf '{"ok":true,"operation":"promote","from":"%s","to":"%s","image":"%s"}\n' \
    "$from_env" "$to_env" "$image_ref"
}

# tera_deploy_rollback <env> <to_sha>
# Rolls back to a specific version by re-deploying it.
tera_deploy_rollback() {
  local env="$1"
  local to_sha="$2"
  _fly_check_env "rollback" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.rollback" "env=$env" "sha=$to_sha" >&2

  # Find the release matching to_sha.
  local releases_raw
  if ! releases_raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl releases --app "$app" --json --limit 20 2>&1); then
    local escaped; escaped=$(tera_json_escape "$releases_raw")
    printf '{"ok":false,"reason":"flyctl_releases_failed","detail":"%s","operation":"rollback"}\n' "$escaped"
    return 1
  fi

  local image_ref version
  read -r image_ref version <<< "$(printf '%s' "$releases_raw" | python3 -c "
import sys, json
sha = sys.argv[1]
data = json.load(sys.stdin)
releases = data if isinstance(data, list) else data.get('releases', [])
for r in releases:
    src = r.get('SourceVersion', '')
    if src.startswith(sha):
        print(r.get('ImageRef',''), r.get('Version',''))
        sys.exit(0)
print('', '')
" "$to_sha" 2>/dev/null || printf ' ')"

  if [ -z "$image_ref" ]; then
    printf '{"ok":false,"reason":"release_not_found","sha":"%s","env":"%s","operation":"rollback"}\n' \
      "$to_sha" "$env"
    return 1
  fi

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl deploy \
      --app "$app" \
      --image "$image_ref" \
      --yes \
      --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_rollback_failed","detail":"%s","operation":"rollback"}\n' "$escaped"
    return 1
  fi

  tera_log "deploy.rollback.ok" "env=$env" "sha=$to_sha" >&2
  printf '{"ok":true,"operation":"rollback","env":"%s","sha":"%s","version":"%s"}\n' \
    "$env" "$to_sha" "${version:-unknown}"
}

# tera_deploy_logs <env> <since>
tera_deploy_logs() {
  local env="$1"
  local since="$2"
  _fly_check_env "logs" || return 1

  local app
  app=$(_fly_app "$env")

  tera_log "deploy.logs" "env=$env" "app=$app" "since=$since" >&2

  local raw
  if ! raw=$(FLY_API_TOKEN="$FLY_API_TOKEN" flyctl logs --app "$app" --json 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"flyctl_logs_failed","detail":"%s","operation":"logs"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"logs","env":"%s","app":"%s","since":"%s","logs":%s}\n' \
    "$env" "$app" "$since" "$raw"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
