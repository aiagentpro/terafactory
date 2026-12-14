#!/usr/bin/env bash
# observability=langfuse — thin shell wrapper for Langfuse OTel span ingestion.
# The real OTel instrumentation happens in the TypeScript engine; this adapter
# provides the curl-based flush path for shell-invoked workflow phases.
#
# Required env vars:
#   LANGFUSE_SECRET_KEY  — Langfuse secret key (never logged)
#   LANGFUSE_PUBLIC_KEY  — Langfuse public key (never logged)
#   LANGFUSE_HOST        — Langfuse host (default: https://cloud.langfuse.com)
#
# See adapters/observability/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

_langfuse_host() {
  printf '%s' "${LANGFUSE_HOST:-https://cloud.langfuse.com}"
}

_langfuse_check() {
  if [ -z "${LANGFUSE_SECRET_KEY:-}" ]; then
    printf '{"ok":false,"reason":"LANGFUSE_SECRET_KEY_not_set","operation":"%s"}\n' "$1"
    return 1
  fi
  if [ -z "${LANGFUSE_PUBLIC_KEY:-}" ]; then
    printf '{"ok":false,"reason":"LANGFUSE_PUBLIC_KEY_not_set","operation":"%s"}\n' "$1"
    return 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"no_http_client","operation":"%s"}\n' "$1"
    return 1
  fi
  return 0
}

# tera_observability_flush_span <span_json>
# Posts a single OTel span JSON object to the Langfuse ingest endpoint.
# Returns {"ok":true,"operation":"flush_span"} on success.
tera_observability_flush_span() {
  local span_json="$1"

  _langfuse_check "flush_span" || return 0

  local host
  host=$(_langfuse_host)

  tera_log "observability.flush_span.start" "host=$host" >&2

  local http_status
  http_status=$(curl -sS \
    --request POST \
    --user "${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}" \
    --header "Content-Type: application/json" \
    --data "$span_json" \
    --write-out '%{http_code}' \
    --output /dev/null \
    "${host}/api/public/ingestion" 2>/dev/null)

  if [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
    printf '{"ok":false,"reason":"http_error","status":%s,"operation":"flush_span"}\n' "$http_status"
    return 0
  fi

  tera_log "observability.flush_span.done" "status=$http_status" >&2

  printf '{"ok":true,"operation":"flush_span"}\n'
}

# Implement the CONTRACT.md functions; Langfuse does not expose these metrics.
tera_observability_error_rate()  { _nc "error_rate"; }
tera_observability_latency_p95() { _nc "latency_p95"; }
tera_observability_alarm_count() { _nc "alarm_count"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
