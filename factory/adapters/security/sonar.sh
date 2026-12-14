#!/usr/bin/env bash
# security=sonar — static analysis by the SonarScanner (LGPL-3.0, run unmodified, ADR-117 D1) on a
# Sonar server: the client's own, or else the platform's, whichever terafactory passes (ADR-117 D4).
# Implements tera_security_sast_scan from adapters/security/CONTRACT.md.
# SONAR_HOST_URL, SONAR_TOKEN and SONAR_ORGANIZATION come from the project's secrets or the platform's own.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_security_secrets_scan() { _nc "secrets_scan"; }
tera_security_deps_scan()    { _nc "deps_scan"; }

tera_security_sast_scan() {
  local target_path="$1"
  local output_path="$2"
  local here
  here="$(dirname "${BASH_SOURCE[0]}")"

  tera_log "security.sast_scan.start" "tool=sonar" "target=$target_path" >&2

  if [ -z "${SONAR_HOST_URL:-}" ] || [ -z "${SONAR_TOKEN:-}" ]; then
    printf '{"ok":false,"reason":"not_configured","tool":"sonar","detail":"no SONAR_HOST_URL and SONAR_TOKEN: add the Sonar server'"'"'s address and a token to the project'"'"'s secrets"}\n'
    return 0
  fi
  if ! command -v sonar-scanner >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"sonar","install":"https://docs.sonarsource.com/sonarqube-server/analyzing-source-code/scanners/sonarscanner"}\n'
    return 0
  fi

  local raw ignores scanner
  # Read before the scan, so it is the version that ran.
  scanner="$(tera_tool_version SonarScanner sonar-scanner --version)"
  raw="$(mktemp)"
  ignores="$(mktemp)"
  # shellcheck disable=SC2064 # the raw reports' paths are fixed now, so the trap removes this run's own files.
  trap "rm -f '$raw' '$ignores'" RETURN
  # sonar.py prints its own result line when the server or the scanner fails.
  python3 -I "$here/sonar.py" "$target_path" "$raw" || return 0
  # NOSONAR stops Sonar raising an issue on its line; each one is a finding of its own.
  (cd "$target_path" && grep -rn -I 'NOSONAR' --exclude-dir=.git . 2>/dev/null || true) > "$ignores"
  local server
  server="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("server_version") or "unknown")' "$raw" 2>/dev/null || printf unknown)"
  python3 -I "$here/findings.py" "$target_path" "$output_path" "sonar=$raw" "sonar-ignores=$ignores" \
    --version "sonar-scanner=$scanner" --version "sonarqube=$server"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
