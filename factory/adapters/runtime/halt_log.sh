#!/usr/bin/env bash
# Halt-log writer. Append-only with hash chaining per factory/guardrails.md §5.3.
# Used by every workflow that hits a HALT condition.
#
# tera_halt <failure_mode> <workflow> <phase> [context_kv ...]

set -euo pipefail

# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

tera_halt() {
  local failure_mode="$1"
  local workflow="$2"
  local phase="$3"
  shift 3

  local audit_dir
  audit_dir=$(tera_audit_dir)
  local halt_dir
  halt_dir="$(tera_runtime_dir)/halt-log"
  mkdir -p "$halt_dir"

  local trace
  trace=$(tera_trace_id)
  local timestamp
  timestamp=$(date -u +"%Y-%m-%dT%H-%M-%SZ")
  local halt_id="${timestamp}-${trace}"

  # Find the previous content_hash (from latest halt-log entry) to chain.
  local prev_hash="GENESIS"
  local prev_file
  prev_file=$(find "$halt_dir" -type f -name '*.yaml' 2>/dev/null \
    | sort \
    | tail -1)
  if [ -n "$prev_file" ]; then
    prev_hash=$(grep -E '^content_hash:' "$prev_file" | awk '{print $2}' | tr -d '"')
  fi

  local entry_path="$halt_dir/$halt_id.yaml"

  # Build the entry without content_hash, hash it, then append the hash.
  {
    printf 'halt_id: "%s"\n' "$halt_id"
    printf 'trace_id: "%s"\n' "$trace"
    printf 'workflow: "%s"\n' "$workflow"
    printf 'phase: "%s"\n' "$phase"
    printf 'failure_mode: "%s"\n' "$failure_mode"
    printf 'timestamp: "%s"\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
    printf 'prev_content_hash: "%s"\n' "$prev_hash"
    printf 'context:\n'
    for kv in "$@"; do
      local k="${kv%%=*}"
      local v="${kv#*=}"
      v=${v//\"/\\\"}
      printf '  %s: "%s"\n' "$k" "$v"
    done
  } > "$entry_path.partial"

  local content_hash
  if command -v shasum >/dev/null 2>&1; then
    content_hash=$(shasum -a 256 "$entry_path.partial" | awk '{print $1}')
  else
    content_hash=$(sha256sum "$entry_path.partial" | awk '{print $1}')
  fi

  {
    cat "$entry_path.partial"
    printf 'content_hash: "%s"\n' "$content_hash"
  } | tera_atomic_write "$entry_path"
  rm -f "$entry_path.partial"

  # Mirror to the audit chain.
  printf '%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$trace" "halt" "$failure_mode" "$content_hash" \
    >> "$audit_dir/audit.log"

  tera_log "halt" "failure_mode=$failure_mode" "workflow=$workflow" "phase=$phase" \
    "halt_id=$halt_id" >&2
  printf '%s\n' "$entry_path"
  return 0
}
