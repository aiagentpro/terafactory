#!/usr/bin/env bash
# tera_run_command — execute a named project command from
# agentic.config.yaml.project.commands.* and return structured JSON.
#
# Used by build, verify, and release workflows to run the project's checks
# by name without embedding project-specific command strings in playbooks.
#
# Usage: tera_run_command <name>
#   name: a check named in project.commands, e.g. install, lint, unit
#
# Output (stdout, always JSON):
#   ok=true:  {"ok":true,"name":"...","command":"...","exit_code":0,"output":"..."}
#   ok=false: {"ok":false,"name":"...","reason":"...","command":"...","exit_code":N,"output":"..."}
#
# Principles: C (set -euo pipefail), B (no secrets in log), E (structured errors).

set -euo pipefail

# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
# shellcheck source=config.sh
. "$(dirname "${BASH_SOURCE[0]}")/config.sh"

tera_run_command() {
  local name="$1"

  local root
  root=$(tera_root) || {
    printf '{"ok":false,"name":"%s","reason":"tera_root_not_found","command":"","exit_code":1,"output":""}\n' "$name"
    return 1
  }

  # Resolve the check's command: project.commands.<name>.run, or the check itself when it is a plain command (ADR-066).
  local cmd
  cmd=$(tera_config_get "project.commands.${name}.run" "" 2>/dev/null) || cmd=""
  [ -n "$cmd" ] || cmd=$(tera_config_get "project.commands.${name}" "" 2>/dev/null) || cmd=""
  # A check written as { run, report } with an empty run reads back as its YAML, not a command.
  case "$cmd" in "report:"*|"run:"*) cmd="" ;; esac

  if [ -z "$cmd" ]; then
    tera_log "run_command.not_configured" "name=$name" >&2
    printf '{"ok":false,"name":"%s","reason":"not_configured","detail":"project.commands.%s not set in agentic.config.yaml","command":"","exit_code":0,"output":""}\n' \
      "$name" "$name"
    return 1
  fi

  tera_log "run_command.start" "name=$name" >&2

  local output=""
  local exit_code=0
  # Run in the project root so relative paths in the command resolve correctly.
  output=$(cd "$root" && eval "$cmd" 2>&1) || exit_code=$?

  # Truncate to 8 KB and escape for inline JSON string.
  local truncated="${output:0:8192}"
  local escaped="${truncated//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  # shellcheck disable=SC2001  # sed used for portable newline replacement
  escaped=$(printf '%s' "$escaped" | sed ':a;N;$!ba;s/\n/\\n/g')

  if [ "$exit_code" -eq 0 ]; then
    tera_log "run_command.ok" "name=$name" >&2
    printf '{"ok":true,"name":"%s","command":"%s","exit_code":0,"output":"%s"}\n' \
      "$name" "$cmd" "$escaped"
  else
    tera_log "run_command.fail" "name=$name" "exit_code=$exit_code" >&2
    printf '{"ok":false,"name":"%s","reason":"command_failed","command":"%s","exit_code":%d,"output":"%s"}\n' \
      "$name" "$cmd" "$exit_code" "$escaped"
    return 1
  fi
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="${1:-}"; shift
  "$fn" "$@"
fi
