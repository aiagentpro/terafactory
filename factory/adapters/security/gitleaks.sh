#!/usr/bin/env bash
# security=gitleaks — secrets in the tree via Gitleaks (MIT, ADR-117).
# Implements tera_security_secrets_scan from adapters/security/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }
_findings() { python3 -I "$(dirname "${BASH_SOURCE[0]}")/findings.py" "$@"; }

tera_security_sast_scan() { _nc "sast_scan"; }
tera_security_deps_scan() { _nc "deps_scan"; }

tera_security_secrets_scan() {
  local target_path="$1"
  local output_path="$2"

  tera_log "security.secrets_scan.start" "target=$target_path" "output=$output_path" >&2

  if ! command -v gitleaks >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"gitleaks","install":"https://github.com/gitleaks/gitleaks/releases"}\n'
    return 0
  fi

  local raw status=0 version
  # Read before the scan, so it is the version that ran.
  version="$(tera_tool_version . gitleaks version)"
  raw="$(mktemp)"
  # shellcheck disable=SC2064 # the raw report's path is fixed now, so the trap removes this run's own file.
  trap "rm -f '$raw'" RETURN
  # The files as they are, not the history: a change is judged on its tree. --exit-code 0, so any other status is the tool's failure.
  gitleaks dir "$target_path" --report-format json --report-path "$raw" --exit-code 0 --ignore-gitleaks-allow --no-banner --log-level error >/dev/null 2>"$raw.err" || status=$?
  if [ "$status" -ne 0 ]; then
    local detail
    detail="$(tail -c 2000 "$raw.err" 2>/dev/null || true)"
    rm -f "$raw.err"
    printf '{"ok":false,"reason":"run_failed","tool":"gitleaks","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$detail")"
    return 0
  fi
  rm -f "$raw.err"
  _findings "$target_path" "$output_path" "gitleaks=$raw" --version "gitleaks=$version"
  tera_log "security.secrets_scan.done" "tool=gitleaks" >&2
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
