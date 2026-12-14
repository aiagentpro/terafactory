#!/usr/bin/env bash
# Common bash engine helpers used by every adapter and workflow phase.
# Sourced via `. "$TERA_RUNTIME"/common.sh` from adapter scripts.
#
# Principles enforced here: B (secret redaction in log calls),
# C (set -euo pipefail), E (structured errors), F (trace_id propagation).

set -euo pipefail

# tera_root — find the consumer repository root. Caller may set TERA_ROOT
# explicitly; otherwise we walk upward looking for agentic.config.yaml.
# shellcheck disable=SC2120  # $1 is an optional start-dir override; callers omit it intentionally
tera_root() {
  if [ -n "${TERA_ROOT:-}" ]; then
    printf '%s\n' "$TERA_ROOT"
    return 0
  fi
  local dir="${1:-$PWD}"
  while [ "$dir" != "/" ]; do
    if [ -f "$dir/agentic.config.yaml" ]; then
      printf '%s\n' "$dir"
      return 0
    fi
    dir=$(dirname "$dir")
  done
  printf 'tera_root: agentic.config.yaml not found\n' >&2
  return 1
}

# tera_runtime_dir — .terafactory/runtime/ (gitignored). Created on demand.
tera_runtime_dir() {
  local root
  root=$(tera_root) || return 1
  local dir="$root/.terafactory/runtime"
  mkdir -p "$dir"
  printf '%s\n' "$dir"
}

# tera_artifacts_dir — .terafactory/artifacts/ (gitignored). Created on demand.
tera_artifacts_dir() {
  local root
  root=$(tera_root) || return 1
  local dir="$root/.terafactory/artifacts"
  mkdir -p "$dir"
  printf '%s\n' "$dir"
}

# tera_audit_dir — .terafactory/audit/ (gitignored, hash-chained log).
tera_audit_dir() {
  local root
  root=$(tera_root) || return 1
  local dir="$root/.terafactory/audit"
  mkdir -p "$dir"
  printf '%s\n' "$dir"
}

# tera_trace_id — read or generate the trace ID for the current run.
tera_trace_id() {
  if [ -n "${TERA_TRACE_ID:-}" ]; then
    printf '%s\n' "$TERA_TRACE_ID"
    return 0
  fi
  # UUID v4 fallback (deterministic only when explicitly set).
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr '[:upper:]' '[:lower:]'
  else
    head -c 16 /dev/urandom | xxd -p \
      | sed 's/\(........\)\(....\)\(....\)\(....\)\(............\)/\1-\2-4\3-8\4-\5/'
  fi
}

# tera_log — structured JSON log line to stdout.
# Usage: tera_log "event_name" "key1=value1" "key2=value2"
# Values containing whitespace must be quoted by the caller.
tera_log() {
  local event="$1"; shift
  local trace
  trace=$(tera_trace_id 2>/dev/null || printf '<unset>')
  local timestamp
  timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local extras=""
  for kv in "$@"; do
    local k="${kv%%=*}"
    local v="${kv#*=}"
    # Redact common secret-name patterns. Principle B.
    case "$k" in
      *KEY*|*TOKEN*|*SECRET*|*PASSWORD*|*PRIVATE*) v="***" ;;
    esac
    # JSON-escape the value (basic — backslashes + quotes).
    v=${v//\\/\\\\}
    v=${v//\"/\\\"}
    extras="${extras},\"${k}\":\"${v}\""
  done
  printf '{"timestamp":"%s","trace_id":"%s","event":"%s"%s}\n' \
    "$timestamp" "$trace" "$event" "$extras"
}

# _tera_autoload_dotenv — source .env (and .env.<TERA_TARGET_ENV>) from the
# project root into the current shell on every adapter invocation. Uses set -a
# so all variables are exported without requiring explicit `export` in .env.
# Principle B: values are never echoed; they land only in the process env.
# shellcheck disable=SC2120
_tera_autoload_dotenv() {
  local root
  root=$(tera_root 2>/dev/null) || return 0
  local env_file="$root/.env"
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
  if [ -n "${TERA_TARGET_ENV:-}" ] && [ -f "$root/.env.${TERA_TARGET_ENV}" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$root/.env.${TERA_TARGET_ENV}"
    set +a
  fi
}
_tera_autoload_dotenv

# tera_atomic_write — write content from stdin to <path> atomically.
# Implements the atomic-write contract from factory/guardrails.md §10.4 / ADR-010.
tera_atomic_write() {
  local target="$1"
  local tmp="${target}.tmp.$$"
  cat > "$tmp"
  mv -f "$tmp" "$target"
}

# tera_json_escape <string> — escape a value for a JSON string literal
# (backslash, quote, newline, CR, tab), so multi-line tool errors keep
# adapter output parseable (CONTRACT.md: stdout is JSON).
tera_json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# tera_tool_version <line-pattern> <command...> — the first version number on the first line of the tool's
# own report of itself that matches the pattern, or "unknown"; bounded, so a tool that hangs never holds a scan.
TERA_TOOL_VERSION_TIMEOUT_S=30
tera_tool_version() {
  local pattern="$1" v bound=()
  shift
  command -v timeout >/dev/null 2>&1 && bound=(timeout "$TERA_TOOL_VERSION_TIMEOUT_S")
  v="$(${bound[@]+"${bound[@]}"} "$@" 2>&1 </dev/null | grep -E -m 1 -e "$pattern" | grep -Eo '[0-9]+(\.[0-9]+)+' | head -n 1)" || true
  printf '%s' "${v:-unknown}"
}

# tera_redact_value — best-effort redact a value if it looks like a secret.
tera_redact_value() {
  local value="$1"
  if [ "${#value}" -gt 24 ] && printf '%s' "$value" | grep -qE '^[A-Za-z0-9_/+=-]+$'; then
    printf '***'
  else
    printf '%s' "$value"
  fi
}
