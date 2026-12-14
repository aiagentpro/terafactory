#!/usr/bin/env bash
# notify=slack — posts messages to Slack via the Web API.
#
# Required env vars:
#   SLACK_BOT_TOKEN  — Slack bot token (xoxb-..., never logged)
#   SLACK_CHANNEL    — default channel ID or name, used when send's <channel> is empty
# Optional:
#   TERA_NOTIFY_TIMEOUT_S — per-request timeout in seconds (default 10)
#
# See adapters/notify/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _SLACK_API="https://slack.com/api"

_slack_check_env() {
  local op="$1"
  if [ -z "${SLACK_BOT_TOKEN:-}" ]; then
    printf '{"ok":false,"reason":"env_not_set","var":"SLACK_BOT_TOKEN","operation":"%s"}\n' "$op"
    return 1
  fi
  if [ -z "${2:-}" ] && [ -z "${SLACK_CHANNEL:-}" ]; then
    printf '{"ok":false,"reason":"env_not_set","var":"SLACK_CHANNEL","operation":"%s"}\n' "$op"
    return 1
  fi
  return 0
}

# _slack_post <method> <payload_json>
_slack_post() {
  local method="$1"
  local payload="$2"

  local raw
  # A notification must never hang the loop: bounded connect + total time.
  if ! raw=$(curl --silent --show-error \
    --max-time "${TERA_NOTIFY_TIMEOUT_S:-10}" \
    --request POST \
    --header "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
    --header "Content-Type: application/json; charset=utf-8" \
    --data "$payload" \
    "${_SLACK_API}/${method}" 2>/dev/null); then
    printf '{"ok":false,"reason":"transport_error"}\n'
    return 1
  fi

  local slack_ok
  slack_ok=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print('true' if json.load(sys.stdin).get('ok') else 'false')" 2>/dev/null || printf 'false')

  if [ "$slack_ok" = "false" ]; then
    local error
    error=$(printf '%s' "$raw" | python3 -c \
      "import sys,json; print(json.load(sys.stdin).get('error','unknown'))" 2>/dev/null || printf 'unknown')
    printf '{"ok":false,"reason":"slack_api_error","error":"%s"}\n' "$error"
    return 1
  fi

  local ts
  ts=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('ts',''))" 2>/dev/null || printf '')

  printf '{"ok":true,"ts":"%s"}\n' "$ts"
}

# tera_notify_send <channel> <subject> <body>
# Posts "*subject*\nbody" to <channel>, or SLACK_CHANNEL when <channel> is empty.
tera_notify_send() {
  local channel="${1:-}"
  local subject="$2"
  local body="$3"
  _slack_check_env "send" "$channel" || return 1
  local target="${channel:-$SLACK_CHANNEL}"

  tera_log "notify.send" "channel=$target" >&2

  local payload
  payload=$(python3 -c "
import json, sys
channel, subject, body = sys.argv[1], sys.argv[2], sys.argv[3]
text = ('*' + subject + '*\\n' + body)[:3000]
print(json.dumps({'channel': channel, 'text': text}))
" "$target" "$subject" "$body")

  local result
  if ! result=$(_slack_post "chat.postMessage" "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"send","channel":"%s"}\n' "$target"
}

# tera_notify_send_rich <title> <body> <color>
# Posts a Block Kit attachment. color ∈ good | warning | danger.
tera_notify_send_rich() {
  local title="$1"
  local body="$2"
  local color="$3"
  _slack_check_env "send_rich" || return 1

  tera_log "notify.send_rich" "channel=$SLACK_CHANNEL" >&2

  # Map semantic color names to hex for the attachment fallback.
  local hex_color
  case "$color" in
    good)    hex_color="#2eb886" ;;
    warning) hex_color="#daa038" ;;
    danger)  hex_color="#cc0000" ;;
    *)       hex_color="$color" ;;
  esac

  local payload
  payload=$(python3 -c "
import json, sys
channel, title, body, color = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
msg = {
    'channel': channel,
    'blocks': [
        {
            'type': 'header',
            'text': {'type': 'plain_text', 'text': title, 'emoji': False}
        },
        {
            'type': 'section',
            'text': {'type': 'mrkdwn', 'text': body}
        }
    ],
    'attachments': [
        {
            'color': color,
            'fallback': title + ': ' + body
        }
    ]
}
print(json.dumps(msg))
" "$SLACK_CHANNEL" "$title" "$body" "$hex_color")

  local result
  if ! result=$(_slack_post "chat.postMessage" "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"send_rich","channel":"%s","color":"%s"}\n' "$SLACK_CHANNEL" "$color"
}

# tera_notify_halt <workflow> <reason> <trace_id>
# Posts a formatted HALT alert to SLACK_CHANNEL.
tera_notify_halt() {
  local workflow="$1"
  local reason="$2"
  local trace_id="$3"
  _slack_check_env "halt" || return 1

  tera_log "notify.halt" "workflow=$workflow" "trace=$trace_id" >&2

  local timestamp
  timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

  local payload
  payload=$(python3 -c "
import json, sys
channel, workflow, reason, trace_id, ts = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
msg = {
    'channel': channel,
    'blocks': [
        {
            'type': 'header',
            'text': {'type': 'plain_text', 'text': ':rotating_light: HALT — ' + workflow, 'emoji': True}
        },
        {
            'type': 'section',
            'fields': [
                {'type': 'mrkdwn', 'text': '*Workflow:*\n' + workflow},
                {'type': 'mrkdwn', 'text': '*Reason:*\n' + reason},
                {'type': 'mrkdwn', 'text': '*Trace ID:*\n\`' + trace_id + '\`'},
                {'type': 'mrkdwn', 'text': '*Time:*\n' + ts}
            ]
        }
    ],
    'attachments': [
        {
            'color': '#cc0000',
            'fallback': 'HALT in ' + workflow + ': ' + reason
        }
    ]
}
print(json.dumps(msg))
" "$SLACK_CHANNEL" "$workflow" "$reason" "$trace_id" "$timestamp")

  local result
  if ! result=$(_slack_post "chat.postMessage" "$payload"); then
    printf '%s\n' "$result"
    return 1
  fi

  printf '{"ok":true,"operation":"halt","workflow":"%s","trace_id":"%s"}\n' "$workflow" "$trace_id"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
