#!/usr/bin/env bash
# security=semgrep — static analysis on the client's own Semgrep account (ADR-117 D2):
# `semgrep ci` runs the policies and rules that account holds, under its licence.
# Implements tera_security_sast_scan from adapters/security/CONTRACT.md.
# SEMGREP_APP_TOKEN is the client's, from the project's secrets (never a value in config).

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_security_secrets_scan() { _nc "secrets_scan"; }
tera_security_deps_scan()    { _nc "deps_scan"; }

tera_security_sast_scan() {
  local target_path="$1"
  local output_path="$2"

  tera_log "security.sast_scan.start" "target=$target_path" "output=$output_path" >&2

  if [ -z "${SEMGREP_APP_TOKEN:-}" ]; then
    printf '{"ok":false,"reason":"not_configured","tool":"semgrep","detail":"no SEMGREP_APP_TOKEN: add the Semgrep account'"'"'s token to the project'"'"'s secrets"}\n'
    return 0
  fi
  if ! command -v semgrep >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"semgrep","install":"pip install semgrep"}\n'
    return 0
  fi

  local raw status=0 version
  # Read before the scan, so it is the version that ran.
  version="$(tera_tool_version . semgrep --version)"
  raw="$(mktemp)"
  # shellcheck disable=SC2064 # the raw report's path is fixed now, so the trap removes this run's own file.
  trap "rm -f '$raw' '$raw.err'" RETURN
  # 0 is clean and 1 is blocking findings; any other status is semgrep's failure (an account refused, a network error).
  (cd "$target_path" && semgrep ci --json --output "$raw" --disable-nosem) >/dev/null 2>"$raw.err" || status=$?
  if [ "$status" -gt 1 ] || [ ! -s "$raw" ]; then
    printf '{"ok":false,"reason":"run_failed","tool":"semgrep","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$(tail -c 2000 "$raw.err" 2>/dev/null || true)")"
    return 0
  fi
  # semgrep's report has the same shape as opengrep's: the same reader converts it, named for its own tool.
  python3 -I "$(dirname "${BASH_SOURCE[0]}")/findings.py" "$target_path" "$output_path" "semgrep=$raw" --version "semgrep=$version"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
