#!/usr/bin/env bash
# notify=discord — posts messages to Discord via webhook.
#
# Required env vars:
#   DISCORD_WEBHOOK_URL  — Discord webhook URL (never logged); it fixes the channel
# Optional:
#   TERA_NOTIFY_TIMEOUT_S — per-request timeout in seconds (default 10)
#
# See adapters/notify/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_discord_check_env() {
  local op="$1"
  if [ -z "${DISCORD_WEBHOOK_URL:-}" ]; then
    printf '{"ok":false,"reason":"env_not_set","var":"DISCORD_WEBHOOK_URL","operation":"%s"}\n' "$op"
    return 1
  fi
  return 0
}

# _discord_post <payload_json>
_discord_post() {
  local payload="$1"

  local raw
  # A notification must never hang the loop: bounded connect + total time.
  if ! raw=$(curl --silent --show-error \
    --max-time "${TERA_NOTIFY_TIMEOUT_S:-10}" \
    --request POST \
    --header "Content-Type: application/json" \
    --data "$payload" \
    --write-out '\n__HTTP_STATUS__%{http_code}' \
    "$DISCORD_WEBHOOK_URL" 2>/dev/null); then
    printf '{"ok":false,"reason":"transport_error"}\n'
    return 1
  fi

  local http_status
  http_status=$(printf '%s' "$raw" | tail -n1 | sed 's/__HTTP_STATUS__//')
  local response
  response=$(printf '%s' "$raw" | sed '$d')

  # Discord returns 204 No Content for successful webhook posts.
  if [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"discord_webhook_error","status":%s,"detail":"%s"}\n' \
      "$http_status" "$escaped"
    return 1
  fi

  printf '{"ok":true,"status":%s}\n' "$http_status"
}

# _discord_color <semantic_name>
# Maps good/warning/danger to Discord embed decimal colors.
_discord_color() {
  case "$1" in
    good)    printf '3066993'  ;;  # green #2eb886
    warning) printf '15908010' ;;  # orange #f2a32a
    danger)  printf '15158332' ;;  # red #e74c3c
    *)       printf '0' ;;
  esac
}

# tera_notify_send <channel> <subject> <body>
# Posts "**subject**\nbody" via the webhook; <channel> is ignored (the webhook fixes it).
tera_notify_send() {
  local subject="$2"
  local body="$3"
  _discord_check_env "send" || return 1

  tera_log "notify.send" >&2

  local payload
  payload=$(python3 -c "
import json, sys
subject, body = sys.argv[1], sys.argv[2]
print(json.dumps({'content': ('**' + subject + '**\\n' + body)[:2000]}))
" "$subject" "$body")

  local result
  if ! result=$(_discord_post "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"send"}\n'
}

# tera_notify_send_rich <title> <body> <color>
# Posts a Discord embed message. color ∈ good | warning | danger.
tera_notify_send_rich() {
  local title="$1"
  local body="$2"
  local color="$3"
  _discord_check_env "send_rich" || return 1

  tera_log "notify.send_rich" >&2

  local color_int
  color_int=$(_discord_color "$color")

  local payload
  payload=$(python3 -c "
import json, sys
title, description, color = sys.argv[1], sys.argv[2], int(sys.argv[3])
msg = {
    'embeds': [{
        'title': title,
        'description': description,
        'color': color
    }]
}
print(json.dumps(msg))
" "$title" "$body" "$color_int")

  local result
  if ! result=$(_discord_post "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"send_rich","color":"%s"}\n' "$color"
}

# tera_notify_halt <workflow> <reason> <trace_id>
# Posts a formatted HALT alert embed.
tera_notify_halt() {
  local workflow="$1"
  local reason="$2"
  local trace_id="$3"
  _discord_check_env "halt" || return 1

  tera_log "notify.halt" "workflow=$workflow" "trace=$trace_id" >&2

  local timestamp
  timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

  local payload
  payload=$(python3 -c "
import json, sys
workflow, reason, trace_id, ts = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
msg = {
    'embeds': [{
        'title': 'HALT — ' + workflow,
        'color': 15158332,
        'fields': [
            {'name': 'Workflow', 'value': workflow, 'inline': True},
            {'name': 'Reason', 'value': reason, 'inline': True},
            {'name': 'Trace ID', 'value': '\`' + trace_id + '\`', 'inline': False},
            {'name': 'Time', 'value': ts, 'inline': False}
        ],
        'footer': {'text': 'terafactory halt alert'}
    }]
}
print(json.dumps(msg))
" "$workflow" "$reason" "$trace_id" "$timestamp")

  local result
  if ! result=$(_discord_post "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"halt","workflow":"%s","trace_id":"%s"}\n' "$workflow" "$trace_id"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
