#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

tera_notify_send() {
  local channel="$1"
  local subject="$2"
  local _body="$3"
  # Even when notify=none, log the intent so audits can see what would
  # have been sent. Subject + body kept; never logs secrets thanks to
  # tera_log redaction (B).
  tera_log "notify_noop" "channel=$channel" "subject=$subject" >&2
  printf '{"ok":true,"operation":"noop","channel":"%s","subject":"%s"}\n' \
    "$channel" "$subject"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
