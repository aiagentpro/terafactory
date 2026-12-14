#!/usr/bin/env bash
# deploy=vercel — wraps the Vercel REST API v6 via curl.
#
# Required env vars:
#   VERCEL_TOKEN       — Vercel API token (never logged)
#   VERCEL_PROJECT_ID  — Vercel project ID
#   VERCEL_ORG_ID      — Vercel org/team ID
#
# See adapters/deploy/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _VERCEL_API="https://api.vercel.com"

_vercel_check_env() {
  local op="$1"
  for var in VERCEL_TOKEN VERCEL_PROJECT_ID VERCEL_ORG_ID; do
    if [ -z "${!var:-}" ]; then
      printf '{"ok":false,"reason":"env_not_set","var":"%s","operation":"%s"}\n' "$var" "$op"
      return 1
    fi
  done
  return 0
}

# _vercel_curl <method> <path> [body_json]
_vercel_curl() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  local url="${_VERCEL_API}${path}"

  local curl_args=(
    --silent --show-error
    --request "$method"
    --header "Authorization: Bearer ${VERCEL_TOKEN}"
    --header "Content-Type: application/json"
    --header "Accept: application/json"
    --write-out '\n__HTTP_STATUS__%{http_code}'
    "$url"
  )

  if [ -n "$body" ]; then
    curl_args+=(--data "$body")
  fi

  local raw
  raw=$(curl "${curl_args[@]}")

  local http_status
  http_status=$(printf '%s' "$raw" | tail -n1 | sed 's/__HTTP_STATUS__//')
  local response
  response=$(printf '%s' "$raw" | sed '$d')

  if [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"http_error","status":%s,"detail":"%s"}\n' \
      "$http_status" "$escaped"
    return 1
  fi

  printf '%s' "$response"
}

# _vercel_team_param — emit teamId query param if VERCEL_ORG_ID is set.
_vercel_team_param() {
  printf 'teamId=%s' "$VERCEL_ORG_ID"
}

# tera_deploy_health_check <env>
tera_deploy_health_check() {
  local env="$1"
  _vercel_check_env "health_check" || return 1

  tera_log "deploy.health_check" "env=$env" >&2

  local team_param
  team_param=$(_vercel_team_param)
  local raw
  if ! raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${env}&limit=1&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"health_check"}\n' "$escaped"
    return 1
  fi

  local deployment_count
  deployment_count=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print(len(json.load(sys.stdin).get('deployments',[])))" 2>/dev/null || printf '0')

  local healthy
  if [ "$deployment_count" -gt 0 ]; then
    healthy="true"
  else
    healthy="false"
  fi

  printf '{"ok":true,"operation":"health_check","env":"%s","healthy":%s}\n' "$env" "$healthy"
}

# tera_deploy_get_env_vars <env>
# Returns env var names only — never values (principle B).
tera_deploy_get_env_vars() {
  local env="$1"
  _vercel_check_env "get_env_vars" || return 1

  tera_log "deploy.get_env_vars" "env=$env" >&2

  local team_param
  team_param=$(_vercel_team_param)
  local raw
  if ! raw=$(_vercel_curl GET \
      "/v9/projects/${VERCEL_PROJECT_ID}/env?${team_param}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_env_failed","detail":"%s","operation":"get_env_vars"}\n' "$escaped"
    return 1
  fi

  # Extract only the variable names, never values (principle B).
  local names
  names=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
envs = data.get('envs', [])
env_target = sys.argv[1]
# Filter to the requested environment target; include vars with no target (all).
names = []
for e in envs:
    targets = e.get('target', [])
    if not targets or env_target in targets:
        names.append({'name': e['key']})
print(json.dumps(names))
" "$env" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"get_env_vars","env":"%s","vars":%s}\n' "$env" "$names"
}

# tera_deploy_get_latest_sha <env>
tera_deploy_get_latest_sha() {
  local env="$1"
  _vercel_check_env "get_latest_sha" || return 1

  tera_log "deploy.get_latest_sha" "env=$env" >&2

  local team_param
  team_param=$(_vercel_team_param)
  local raw
  if ! raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${env}&limit=1&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"get_latest_sha"}\n' "$escaped"
    return 1
  fi

  local sha
  sha=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
deployments = data.get('deployments', [])
if deployments:
    print(deployments[0].get('meta', {}).get('githubCommitSha', deployments[0].get('uid', '')))
else:
    print('')
" 2>/dev/null || printf '')

  if [ -z "$sha" ]; then
    printf '{"ok":false,"reason":"no_deployment_found","env":"%s","operation":"get_latest_sha"}\n' "$env"
    return 1
  fi

  printf '{"ok":true,"operation":"get_latest_sha","env":"%s","sha":"%s"}\n' "$env" "$sha"
}

# tera_deploy_get_current_sha <env>
# Returns the git SHA of the deployment currently aliased/serving traffic
# for the target environment. Uses the most recent READY deployment for that
# target — in Vercel the promoted deployment is always the latest READY one
# per target alias.
tera_deploy_get_current_sha() {
  local env="$1"
  _vercel_check_env "get_current_sha" || return 1

  tera_log "deploy.get_current_sha" "env=$env" >&2

  local team_param
  team_param=$(_vercel_team_param)
  local raw
  if ! raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${env}&limit=1&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"get_current_sha"}\n' "$escaped"
    return 1
  fi

  local sha
  sha=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
deployments = data.get('deployments', [])
if deployments:
    print(deployments[0].get('meta', {}).get('githubCommitSha', deployments[0].get('uid', '')))
else:
    print('')
" 2>/dev/null || printf '')

  if [ -z "$sha" ]; then
    printf '{"ok":false,"reason":"no_active_deployment","env":"%s","operation":"get_current_sha"}\n' "$env"
    return 1
  fi

  printf '{"ok":true,"operation":"get_current_sha","env":"%s","sha":"%s"}\n' "$env" "$sha"
}

# tera_deploy_promote <from_env> <to_env>
# Promotes the latest ready deployment from from_env by aliasing it to to_env.
tera_deploy_promote() {
  local from_env="$1"
  local to_env="$2"
  _vercel_check_env "promote" || return 1

  tera_log "deploy.promote" "from=$from_env" "to=$to_env" >&2

  local team_param
  team_param=$(_vercel_team_param)

  # Find the latest READY deployment in from_env.
  local deployments_raw
  if ! deployments_raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${from_env}&limit=1&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$deployments_raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"promote"}\n' "$escaped"
    return 1
  fi

  local deployment_id
  deployment_id=$(printf '%s' "$deployments_raw" | python3 -c \
    "import sys,json; d=json.load(sys.stdin).get('deployments',[]); print(d[0]['uid'] if d else '')" \
    2>/dev/null || printf '')

  if [ -z "$deployment_id" ]; then
    printf '{"ok":false,"reason":"no_ready_deployment","from_env":"%s","operation":"promote"}\n' "$from_env"
    return 1
  fi

  # Promote by patching the deployment target alias.
  local body
  body=$(python3 -c "import json,sys; print(json.dumps({'target': sys.argv[1]}))" "$to_env")

  local raw
  if ! raw=$(_vercel_curl PATCH \
      "/v12/deployments/${deployment_id}?${team_param}" \
      "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_promote_failed","detail":"%s","operation":"promote"}\n' "$escaped"
    return 1
  fi

  local dep_url
  dep_url=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('url',''))" 2>/dev/null || printf '')

  tera_log "deploy.promote.ok" "deployment=$deployment_id" "to=$to_env" >&2
  printf '{"ok":true,"operation":"promote","from":"%s","to":"%s","deployment_id":"%s","url":"%s"}\n' \
    "$from_env" "$to_env" "$deployment_id" "$dep_url"
}

# tera_deploy_rollback <env> <to_sha>
# Rolls back by finding the most recent READY deployment matching to_sha
# and re-promoting it.
tera_deploy_rollback() {
  local env="$1"
  local to_sha="$2"
  _vercel_check_env "rollback" || return 1

  tera_log "deploy.rollback" "env=$env" "sha=$to_sha" >&2

  local team_param
  team_param=$(_vercel_team_param)

  # Fetch recent deployments and find one matching the SHA.
  local deployments_raw
  if ! deployments_raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${env}&limit=20&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$deployments_raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"rollback"}\n' "$escaped"
    return 1
  fi

  local deployment_id
  deployment_id=$(printf '%s' "$deployments_raw" | python3 -c "
import sys, json
sha = sys.argv[1]
data = json.load(sys.stdin)
for d in data.get('deployments', []):
    commit_sha = d.get('meta', {}).get('githubCommitSha', '')
    if commit_sha.startswith(sha):
        print(d['uid'])
        sys.exit(0)
print('')
" "$to_sha" 2>/dev/null || printf '')

  if [ -z "$deployment_id" ]; then
    printf '{"ok":false,"reason":"deployment_not_found","sha":"%s","env":"%s","operation":"rollback"}\n' \
      "$to_sha" "$env"
    return 1
  fi

  # Re-promote the found deployment by patching its target.
  local body
  body=$(python3 -c "import json,sys; print(json.dumps({'target': sys.argv[1]}))" "$env")

  local raw
  if ! raw=$(_vercel_curl PATCH \
      "/v12/deployments/${deployment_id}?${team_param}" \
      "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_rollback_failed","detail":"%s","operation":"rollback"}\n' "$escaped"
    return 1
  fi

  tera_log "deploy.rollback.ok" "deployment=$deployment_id" "sha=$to_sha" >&2
  printf '{"ok":true,"operation":"rollback","env":"%s","sha":"%s","deployment_id":"%s"}\n' \
    "$env" "$to_sha" "$deployment_id"
}

# tera_deploy_logs <env> <since>
# since is an ISO 8601 timestamp. Returns recent log lines.
tera_deploy_logs() {
  local env="$1"
  local since="$2"
  _vercel_check_env "logs" || return 1

  tera_log "deploy.logs" "env=$env" "since=$since" >&2

  local team_param
  team_param=$(_vercel_team_param)

  # Get the latest deployment ID first.
  local deployments_raw
  if ! deployments_raw=$(_vercel_curl GET \
      "/v6/deployments?projectId=${VERCEL_PROJECT_ID}&${team_param}&target=${env}&limit=1&state=READY" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$deployments_raw")
    printf '{"ok":false,"reason":"vercel_api_failed","detail":"%s","operation":"logs"}\n' "$escaped"
    return 1
  fi

  local deployment_id
  deployment_id=$(printf '%s' "$deployments_raw" | python3 -c \
    "import sys,json; d=json.load(sys.stdin).get('deployments',[]); print(d[0]['uid'] if d else '')" \
    2>/dev/null || printf '')

  if [ -z "$deployment_id" ]; then
    printf '{"ok":false,"reason":"no_deployment_found","env":"%s","operation":"logs"}\n' "$env"
    return 1
  fi

  local raw
  if ! raw=$(_vercel_curl GET \
      "/v2/deployments/${deployment_id}/events?${team_param}&limit=100" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"vercel_logs_failed","detail":"%s","operation":"logs"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"logs","env":"%s","deployment_id":"%s","logs":%s}\n' \
    "$env" "$deployment_id" "$raw"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
