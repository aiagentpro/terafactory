#!/usr/bin/env bash
# security=snyk — dependencies by `snyk test` and code by `snyk code test` (ADR-117 D4),
# on the client's own Snyk account or else the platform's, whichever terafactory passes.
# Implements tera_security_deps_scan and tera_security_sast_scan from adapters/security/CONTRACT.md.
# SNYK_TOKEN and SNYK_ORG come from the project's secrets or the platform's own (never a value in config).

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }
_findings() { python3 -I "$(dirname "${BASH_SOURCE[0]}")/findings.py" "$@" --version "snyk=$_SNYK_VERSION"; }

tera_security_secrets_scan() { _nc "secrets_scan"; }

# _snyk_ready — prints the not-configured or not-installed result and fails when snyk cannot run.
_snyk_ready() {
  if [ -z "${SNYK_TOKEN:-}" ] || [ -z "${SNYK_ORG:-}" ]; then
    printf '{"ok":false,"reason":"not_configured","tool":"snyk","detail":"no SNYK_TOKEN and SNYK_ORG: add the Snyk account'"'"'s token and organization to the project'"'"'s secrets"}\n'
    return 1
  fi
  if ! command -v snyk >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"snyk","install":"https://github.com/snyk/cli/releases"}\n'
    return 1
  fi
  # Read before the scan, so it is the version that ran.
  _SNYK_VERSION="$(tera_tool_version . snyk --version)"
}

# _snyk_run <label> <raw> <target> <args...> — runs snyk in <target>, writing its report to <raw>; prints its exit status.
_snyk_run() {
  local raw="$2" target="$3" status=0
  shift 3
  # Snyk's own metrics stay off; the analysis itself goes to the account the token is for.
  (cd "$target" && SNYK_DISABLE_ANALYTICS=1 snyk "$@" --org="$SNYK_ORG") >/dev/null 2>"$raw.err" || status=$?
  printf '%s' "$status"
}

_snyk_failed() {
  printf '{"ok":false,"reason":"run_failed","tool":"snyk","exit_code":%s,"detail":"%s"}\n' "$1" "$(tera_json_escape "$(tail -c 2000 "$2.err" 2>/dev/null || true)")"
}

tera_security_deps_scan() {
  local target_path="$1"
  local output_path="$2"

  tera_log "security.deps_scan.start" "tool=snyk" "target=$target_path" >&2
  _snyk_ready || return 0

  local raw status
  raw="$(mktemp)"
  # shellcheck disable=SC2064 # the raw report's path is fixed now, so the trap removes this run's own file.
  trap "rm -f '$raw' '$raw.err'" RETURN
  # 0 is clean, 1 is vulnerabilities, 2 is a failure (some projects may still be in the report), 3 is no manifest snyk reads.
  status="$(_snyk_run deps "$raw" "$target_path" test --all-projects --json-file-output="$raw")"
  case "$status" in
    0|1) _findings "$target_path" "$output_path" "snyk-deps=$raw" ;;
    3) : > "$raw"; _findings "$target_path" "$output_path" "snyk-deps=$raw" --not-run "snyk=no dependency manifest snyk can read" ;;
    *)
      if [ -s "$raw" ] && python3 -I -c 'import json,sys; json.load(open(sys.argv[1]))' "$raw" 2>/dev/null; then
        # Projects it could not test are in the report as errors; the reader names each as not run.
        _findings "$target_path" "$output_path" "snyk-deps=$raw"
      else
        _snyk_failed "$status" "$raw"
      fi
      ;;
  esac
}

tera_security_sast_scan() {
  local target_path="$1"
  local output_path="$2"

  tera_log "security.sast_scan.start" "tool=snyk" "target=$target_path" >&2
  _snyk_ready || return 0

  local raw ignores status
  raw="$(mktemp)"
  ignores="$(mktemp)"
  # shellcheck disable=SC2064 # the raw reports' paths are fixed now, so the trap removes this run's own files.
  trap "rm -f '$raw' '$raw.err' '$ignores'" RETURN
  status="$(_snyk_run code "$raw" "$target_path" code test --sarif-file-output="$raw")"
  if [ "$status" -eq 3 ]; then
    : > "$raw"
    _findings "$target_path" "$output_path" "snyk-code=$raw" --not-run "snyk-code=no code Snyk Code reads"
    return 0
  fi
  if [ "$status" -gt 1 ] || [ ! -s "$raw" ]; then
    _snyk_failed "$status" "$raw"
    return 0
  fi
  # Snyk Code honours `deepcode ignore` comments in the code; each is a finding of its own, so one the change adds fails like what it hides.
  (cd "$target_path" && grep -rn -I -E 'deepcode ignore' --exclude-dir=.git . 2>/dev/null || true) > "$ignores"
  _findings "$target_path" "$output_path" "snyk-code=$raw" "snyk-ignores=$ignores"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
