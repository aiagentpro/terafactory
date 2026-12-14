#!/usr/bin/env bash
# test=playwright — E2E tests via Playwright.
# Implements tera_test_e2e_run from adapters/test/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_test_e2e_run() {
  local config_path="$1"
  local output_path="$2"

  tera_log "test.e2e_run.start" "config=$config_path" "output=$output_path" >&2

  # Playwright may be a local or global install; check both.
  if ! (cd "$config_path" && npx playwright --version >/dev/null 2>&1); then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"playwright","install":"npm install -D @playwright/test"}\n'
    return 0
  fi

  local report_dir
  report_dir="$(dirname "$output_path")"
  mkdir -p "$report_dir"

  # Run tests; don't fail the adapter on test failures — callers read results.
  (cd "$config_path" && npx playwright test --reporter=json \
    "--output=$report_dir" 2>/dev/null > "$output_path") || true

  local passed failed skipped
  passed=0; failed=0; skipped=0

  if [ -f "$output_path" ]; then
    passed=$(python3 -c "
import sys, json
try:
    data = json.load(open(sys.argv[1]))
    print(data.get('stats', {}).get('expected', 0))
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')

    failed=$(python3 -c "
import sys, json
try:
    data = json.load(open(sys.argv[1]))
    print(data.get('stats', {}).get('unexpected', 0))
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')

    skipped=$(python3 -c "
import sys, json
try:
    data = json.load(open(sys.argv[1]))
    print(data.get('stats', {}).get('skipped', 0))
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')
  fi

  tera_log "test.e2e_run.done" "passed=$passed" "failed=$failed" >&2

  printf '{"ok":true,"tool":"playwright","passed":%s,"failed":%s,"skipped":%s,"output_path":"%s"}\n' \
    "$passed" "$failed" "$skipped" "$output_path"
}

tera_test_contract_run() { _nc "contract_run"; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
