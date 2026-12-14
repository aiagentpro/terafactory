#!/usr/bin/env bash
# db=atlas — database migration via the Atlas CLI.
# Implements all functions from adapters/db/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_atlas_check() {
  if ! command -v atlas >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"atlas","install":"brew install ariga/tap/atlas"}\n'
    return 1
  fi
  return 0
}

tera_db_migrate_lint() {
  local migrations_dir="$1"
  local output_path="$2"

  tera_log "db.migrate_lint.start" "dir=$migrations_dir" "output=$output_path" >&2

  _atlas_check || return 0

  mkdir -p "$(dirname "$output_path")"

  atlas migrate lint --format json --dir "file://$migrations_dir" 2>/dev/null > "$output_path" || true

  local error_count warning_count destructive_ops
  error_count=0; warning_count=0; destructive_ops=0

  if [ -f "$output_path" ]; then
    error_count=$(python3 -c "
import sys, json
try:
    data = json.load(open(sys.argv[1]))
    files = data.get('Files', []) if isinstance(data, dict) else []
    total = sum(len(f.get('Reports', [])) for f in files)
    print(total)
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')

    destructive_ops=$(python3 -c "
import sys, json
try:
    data = json.load(open(sys.argv[1]))
    files = data.get('Files', []) if isinstance(data, dict) else []
    keywords = {'DROP', 'TRUNCATE', 'DELETE'}
    count = 0
    for f in files:
        for r in f.get('Reports', []):
            for stmt in r.get('Stmts', []):
                text = stmt.get('Text', '').upper()
                if any(kw in text for kw in keywords):
                    count += 1
    print(count)
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')
  fi

  tera_log "db.migrate_lint.done" "errors=$error_count" "destructive=$destructive_ops" >&2

  printf '{"ok":true,"tool":"atlas","error_count":%s,"warning_count":%s,"destructive_ops":%s,"output_path":"%s"}\n' \
    "$error_count" "$warning_count" "$destructive_ops" "$output_path"
}

tera_db_migrate_plan() {
  local migrations_dir="$1"
  local output_path="$2"

  tera_log "db.migrate_plan.start" "dir=$migrations_dir" "output=$output_path" >&2

  _atlas_check || return 0

  mkdir -p "$(dirname "$output_path")"

  atlas migrate diff --dir "file://$migrations_dir" --format json 2>/dev/null > "$output_path" || true

  tera_log "db.migrate_plan.done" >&2

  printf '{"ok":true,"tool":"atlas","output_path":"%s"}\n' "$output_path"
}

tera_db_migrate_apply() {
  local migrations_dir="$1"

  tera_log "db.migrate_apply.start" "dir=$migrations_dir" >&2

  _atlas_check || return 0

  atlas migrate apply --dir "file://$migrations_dir"

  tera_log "db.migrate_apply.done" >&2

  printf '{"ok":true,"tool":"atlas","operation":"migrate_apply"}\n'
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
