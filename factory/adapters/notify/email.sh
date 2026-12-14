#!/usr/bin/env bash
# notify=email — sends a plain-text email through an SMTP server.
#
# Required env vars:
#   SMTP_URL   — smtps://smtp.example.com:465 or smtp://smtp.example.com:587 (STARTTLS is required)
#   SMTP_FROM  — the sender address, e.g. terafactory@acme.test
# Optional:
#   SMTP_USER, SMTP_PASSWORD — the SMTP login (never logged)
#   TERA_NOTIFY_TIMEOUT_S    — per-message timeout in seconds (default 10)
#
# tera_notify_send <to> <subject> <body>: <to> is the recipient's address.
# See adapters/notify/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

tera_notify_send() {
  local to="${1:-}" subject="$2" body="$3"
  local var
  for var in SMTP_URL SMTP_FROM; do
    if [ -z "${!var:-}" ]; then
      printf '{"ok":false,"reason":"env_not_set","var":"%s","operation":"send"}\n' "$var"
      return 1
    fi
  done
  # One address, no header injection: a line break or a space would start another header or recipient.
  if ! printf '%s' "$to" | grep -Eq '^[^[:space:]@<>,;]+@[^[:space:]@<>,;]+$'; then
    printf '{"ok":false,"reason":"bad_recipient","operation":"send"}\n'
    return 1
  fi
  subject=$(printf '%s' "$subject" | tr '\r\n' '  ')
  local message; message=$(mktemp)
  # shellcheck disable=SC2064 # expand now: the trap must remove this call's file.
  trap "rm -f '$message'" RETURN
  printf 'From: %s\r\nTo: %s\r\nSubject: %s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n' "$SMTP_FROM" "$to" "$subject" "$body" > "$message"
  local -a auth=()
  if [ -n "${SMTP_USER:-}" ]; then auth=(--user "${SMTP_USER}:${SMTP_PASSWORD:-}"); fi
  local err
  if ! err=$(curl --silent --show-error --ssl-reqd \
      --max-time "${TERA_NOTIFY_TIMEOUT_S:-10}" \
      --url "$SMTP_URL" \
      "${auth[@]+"${auth[@]}"}" \
      --mail-from "$SMTP_FROM" --mail-rcpt "$to" \
      --upload-file "$message" 2>&1); then
    local escaped; escaped=$(tera_json_escape "${err:0:300}")
    printf '{"ok":false,"reason":"transport_error","detail":"%s","operation":"send"}\n' "$escaped"
    return 1
  fi
  tera_log "notify.email.sent" "to=$to" >&2
  printf '{"ok":true,"operation":"send","channel":"email"}\n'
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
