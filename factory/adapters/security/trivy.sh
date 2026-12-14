#!/usr/bin/env bash
# security=trivy — dependency vulnerabilities and secrets in the tree via Trivy (Apache-2.0, ADR-117).
# Implements tera_security_deps_scan and tera_security_secrets_scan from adapters/security/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }
_findings() { python3 -I "$(dirname "${BASH_SOURCE[0]}")/findings.py" "$@"; }

tera_security_sast_scan() { _nc "sast_scan"; }

# _scan <raw> <target> <scanner> [flags...]: one trivy fs scan; one scanner per gate, so a secret is never counted twice.
_scan() {
  local raw="$1" target_path="$2" scanner="$3"; shift 3
  trivy fs "$target_path" --scanners "$scanner" --format json --output "$raw" --quiet --skip-dirs node_modules --skip-dirs .terafactory "$@" >/dev/null 2>"$raw.err"
}

# _locked <command...>: runs it holding the cache's lock where flock exists, so two scans never update the database at once.
_locked() {
  if command -v flock >/dev/null 2>&1; then
    local dir="${TRIVY_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/trivy}"
    mkdir -p "$dir"
    # The lock on a descriptor, so the command may be one of this script's functions.
    ( flock 9 && "$@" ) 9>"$dir/.tera.lock"
  else
    "$@"
  fi
}

# _trivy <scanner> <reader> <target> <output>: one trivy fs scan, converted; a run that failed says so, never zero findings.
# A vulnerability scan updates its database first; when the update fails it scans on the database it has,
# and the result says when that database was made, so the gate can refuse one past the policy's limit.
_trivy() {
  local scanner="$1" reader="$2" target_path="$3" output_path="$4"
  if ! command -v trivy >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"trivy","install":"https://github.com/aquasecurity/trivy/releases"}\n'
    return 0
  fi
  local raw status=0 update_failed=false version
  # Read before the scan, so it is the version that ran.
  version="$(tera_tool_version '^Version' trivy version)"
  raw="$(mktemp)"
  # shellcheck disable=SC2064 # the raw report's path is fixed now, so the trap removes this run's own file.
  trap "rm -f '$raw' '$raw.err'" RETURN
  # A project that allows only some licences has every package listed, to look each one's up.
  local list=()
  [ "$scanner" = "vuln" ] && [ -n "${TERA_ALLOWED_LICENCES:-}" ] && list=(--list-all-pkgs)
  if [ "$scanner" = "vuln" ]; then
    _locked _scan "$raw" "$target_path" vuln ${list[@]+"${list[@]}"} || status=$?
    if [ "$status" -ne 0 ]; then
      # The update, or the registry it reads, failed: scan on the database already here, if there is one.
      update_failed=true; status=0
      _locked _scan "$raw" "$target_path" vuln --skip-db-update ${list[@]+"${list[@]}"} || status=$?
    fi
  else
    _scan "$raw" "$target_path" "$scanner" --skip-db-update || status=$?
  fi
  if [ "$status" -ne 0 ] || [ ! -s "$raw" ]; then
    printf '{"ok":false,"reason":"run_failed","tool":"trivy","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$(tail -c 2000 "$raw.err" 2>/dev/null || true)")"
    return 0
  fi
  local db=""
  if [ "$scanner" = "vuln" ]; then
    db="$(trivy version --format json 2>/dev/null | python3 -I -c 'import json,sys
d = (json.load(sys.stdin) or {}).get("VulnerabilityDB") or {}
print(json.dumps({"updated_at": d.get("UpdatedAt"), "downloaded_at": d.get("DownloadedAt"), "update_failed": sys.argv[1] == "true"}))' "$update_failed" 2>/dev/null || printf '{"updated_at":null,"update_failed":%s}' "$update_failed")"
  fi
  local sources=("$reader=$raw" --version "trivy=$version")
  if [ ${#list[@]} -gt 0 ]; then
    python3 -I "$(dirname "${BASH_SOURCE[0]}")/licences.py" "$raw" "$TERA_ALLOWED_LICENCES" "${XDG_CACHE_HOME:-$HOME/.cache}/tera-licences" "$raw.licences"
    sources+=("licences=$raw.licences")
  fi
  if [ -n "$db" ]; then
    _findings "$target_path" "$output_path" "${sources[@]}" --db "$db"
  else
    _findings "$target_path" "$output_path" "${sources[@]}"
  fi
  rm -f "$raw.licences"
}

# The secrets committed in the tree (the EU AI Act pack's Art. 15 cybersecurity control, ADR-099 D8).
tera_security_secrets_scan() {
  tera_log "security.secrets_scan.start" "target=$1" "output=$2" >&2
  _trivy secret trivy-secret "$1" "$2"
}

tera_security_deps_scan() {
  tera_log "security.deps_scan.start" "target=$1" "output=$2" >&2
  _trivy vuln trivy-vuln "$1" "$2"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
