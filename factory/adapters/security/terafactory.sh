#!/usr/bin/env bash
# security=terafactory — static analysis by the scanners terafactory ships (ADR-117 D2):
# Bandit for Python, eslint-plugin-security for JavaScript and TypeScript, and
# Opengrep with terafactory's own rule pack (rules/) for the stacks and classes
# they miss. Implements tera_security_sast_scan from adapters/security/CONTRACT.md.
#
# Each runs with the change's own suppressions ignored (# nosec, nosemgrep,
# eslint-disable): an agent asked to make a scan pass cannot hide a finding by
# annotating it.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

# Folders no scan reads: dependencies, build output and the factory's own runtime.
_SKIP_DIRS=(.git node_modules vendor .venv venv dist build target .terafactory __pycache__)
# Where the image installs ESLint with eslint-plugin-security and the TypeScript parser.
_ESLINT_HOME="${TERA_ESLINT_HOME:-/opt/tera-eslint}"

tera_security_secrets_scan() { _nc "secrets_scan"; }
tera_security_deps_scan() { _nc "deps_scan"; }

# _has <target> <ext>...: whether any file outside the skipped folders has one of the extensions.
_has() {
  local target="$1"; shift
  local prune=() name=()
  local d e
  for d in "${_SKIP_DIRS[@]}"; do prune+=(-name "$d" -o); done
  for e in "$@"; do name+=(-name "*.$e" -o); done
  [ -n "$(find "$target" \( "${prune[@]::${#prune[@]}-1}" \) -prune -o -type f \( "${name[@]::${#name[@]}-1}" \) -print -quit 2>/dev/null)" ]
}

tera_security_sast_scan() {
  local target_path="$1"
  local output_path="$2"

  tera_log "security.sast_scan.start" "target=$target_path" "output=$output_path" >&2

  local work
  work="$(mktemp -d)"
  # shellcheck disable=SC2064 # the working folder is fixed now, so the trap removes this run's own files.
  trap "rm -rf '$work'" RETURN
  local sources=() not_run=() versions=() ran=0 wanted=0 status

  if _has "$target_path" py; then
    wanted=1
    if command -v bandit >/dev/null 2>&1; then
      # Each version is read before its scan, so it is the version that ran.
      versions+=(--version "bandit=$(tera_tool_version . bandit --version)")
      status=0
      bandit -r "$target_path" -f json -o "$work/bandit.json" -q --exit-zero --ignore-nosec \
        -x "$(IFS=,; printf '%s' "${_SKIP_DIRS[*]/#/$target_path/}")" >/dev/null 2>"$work/bandit.err" || status=$?
      if [ "$status" -ne 0 ]; then
        printf '{"ok":false,"reason":"run_failed","tool":"bandit","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$(tail -c 2000 "$work/bandit.err")")"
        return 0
      fi
      sources+=("bandit=$work/bandit.json"); ran=1
    else
      not_run+=(--not-run "bandit=tool_not_installed")
    fi
  fi

  if _has "$target_path" js jsx mjs cjs ts tsx; then
    wanted=1
    if [ -x "$_ESLINT_HOME/node_modules/.bin/eslint" ]; then
      versions+=(--version "eslint=$(tera_tool_version . "$_ESLINT_HOME/node_modules/.bin/eslint" --version)"
        --version "eslint-plugin-security=$(tera_tool_version . node -p "require('$_ESLINT_HOME/node_modules/eslint-plugin-security/package.json').version")")
      status=0
      # ESLint reads only files under the folder it runs in; 0 is clean, 1 found problems, anything else is its failure.
      (cd "$target_path" && TERA_ESLINT_HOME="$_ESLINT_HOME" "$_ESLINT_HOME/node_modules/.bin/eslint" --no-config-lookup -c "$_here/eslint.config.mjs" \
        --no-inline-config --no-warn-ignored -f json -o "$work/eslint.json" .) >/dev/null 2>"$work/eslint.err" || status=$?
      if [ "$status" -gt 1 ]; then
        printf '{"ok":false,"reason":"run_failed","tool":"eslint-plugin-security","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$(tail -c 2000 "$work/eslint.err")")"
        return 0
      fi
      sources+=("eslint-plugin-security=$work/eslint.json"); ran=1
    else
      not_run+=(--not-run "eslint-plugin-security=tool_not_installed")
    fi
  fi

  if _has "$target_path" py go java rb php cs js jsx mjs cjs ts tsx; then
    wanted=1
    if command -v opengrep >/dev/null 2>&1; then
      local exclude=() d
      for d in "${_SKIP_DIRS[@]}"; do exclude+=(--exclude "$d"); done
      versions+=(--version "opengrep=$(tera_tool_version . opengrep --version)")
      status=0
      # Run inside the target: Opengrep's --exclude matches every part of a path, so a worktree under .terafactory would be skipped whole.
      (cd "$target_path" && opengrep scan --config "${TERA_SAST_RULES:-$_here/rules}" --json --output "$work/opengrep.json" --quiet --disable-nosem \
        "${exclude[@]}" .) >/dev/null 2>"$work/opengrep.err" || status=$?
      # 0 and 1 are a finished scan (1: it found something); anything else, or no report, is its failure.
      if [ "$status" -gt 1 ] || [ ! -s "$work/opengrep.json" ]; then
        printf '{"ok":false,"reason":"run_failed","tool":"opengrep","exit_code":%s,"detail":"%s"}\n' "$status" "$(tera_json_escape "$(tail -c 2000 "$work/opengrep.err")")"
        return 0
      fi
      sources+=("opengrep=$work/opengrep.json"); ran=1
    else
      not_run+=(--not-run "opengrep=tool_not_installed")
    fi
  fi

  if [ "$wanted" -eq 0 ]; then
    printf '{"ok":false,"reason":"no_supported_files","tool":"terafactory","detail":"no file of a language these scanners read"}\n'
    return 0
  fi
  if [ "$ran" -eq 0 ]; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"terafactory","install":"the server image carries bandit, eslint-plugin-security and opengrep"}\n'
    return 0
  fi
  # Expanded so, an empty list is no argument on bash 3 too.
  python3 -I "$_here/findings.py" "$target_path" "$output_path" "${sources[@]}" ${not_run[@]+"${not_run[@]}"} ${versions[@]+"${versions[@]}"}
  tera_log "security.sast_scan.done" "tools=${#sources[@]}" >&2
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
