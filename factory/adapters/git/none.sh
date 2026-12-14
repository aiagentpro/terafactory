#!/usr/bin/env bash
# git=none — host operations return not_configured; tera_git_branch_push
# no-ops successfully and tera_git_rebase performs the local rebase. Used
# when no git host adapter is configured.
#
# See adapters/git/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

tera_git_pr_create()              { _nc "pr_create"; }
tera_git_pr_get()                 { _nc "pr_get"; }
tera_git_pr_view()                { _nc "pr_view"; }
tera_git_pr_checks()              { _nc "pr_checks"; }
tera_git_commit_check_runs()      { _nc "commit_check_runs"; }
tera_git_commit_statuses()        { _nc "commit_statuses"; }
tera_git_check_run_log()          { _nc "check_run_log"; }
tera_git_check_run_annotations()  { _nc "check_run_annotations"; }
tera_git_run_artifact()           { _nc "run_artifact"; }
tera_git_commit_pull_head()       { _nc "commit_pull_head"; }
tera_git_check_run_publish()      { _nc "check_run_publish"; }
tera_git_pr_merge()               { _nc "pr_merge"; }
tera_git_pr_add_comment()         { _nc "pr_add_comment"; }
tera_git_pr_close()               { _nc "pr_close"; }
tera_git_job_steps()              { _nc "job_steps"; }
tera_git_run_failed_jobs()        { _nc "run_failed_jobs"; }
tera_git_pr_context()             { _nc "pr_context"; }
tera_git_issue_context()          { _nc "issue_context"; }
tera_git_pr_update_body()         { _nc "pr_update_body"; }
tera_git_pr_list_open()           { _nc "pr_list_open"; }
tera_git_pr_list()                { _nc "pr_list"; }
tera_git_workflow_run()           { _nc "workflow_run"; }
tera_git_branch_protection_get()  { _nc "branch_protection_get"; }
tera_git_branch_require_check()   { _nc "branch_require_check"; }

# branch_exists uses plain git — no remote host API needed.
tera_git_branch_exists() {
  local branch="${1:-}"
  local ref
  ref=$(git ls-remote --heads origin "refs/heads/${branch}" 2>/dev/null || true)
  if [ -n "$ref" ]; then
    printf '{"ok":true,"operation":"branch_exists","branch":"%s","exists":true}\n' "$branch"
  else
    printf '{"ok":true,"operation":"branch_exists","branch":"%s","exists":false}\n' "$branch"
  fi
}

# branch_list_with_pattern uses git ls-remote — no host API credentials needed.
tera_git_branch_list_with_pattern() {
  local -a patterns=("$@")
  local raw
  raw=$(git ls-remote --heads origin 2>/dev/null | awk '{print $2}' | sed 's|refs/heads/||' || true)
  local -a matched=()
  while IFS= read -r branch; do
    [ -z "$branch" ] && continue
    for prefix in "${patterns[@]}"; do
      case "$branch" in
        "$prefix"/*) matched+=("\"$branch\""); break ;;
      esac
    done
  done <<< "$raw"
  local branches_json="[]"
  if [ "${#matched[@]}" -gt 0 ]; then
    branches_json="[$(IFS=,; printf '%s' "${matched[*]}")]"
  fi
  printf '{"ok":true,"operation":"branch_list_with_pattern","branches":%s}\n' "$branches_json"
}

# pr_list_for_branch requires a host API — not available without a configured adapter.
tera_git_pr_list_for_branch() { _nc "pr_list_for_branch"; }
tera_git_app_token() { _nc "app_token"; }

# rebase is a local git operation — the account-free merge queue needs a
# real rebase so the certified subject is built on the recorded base.
# Same contract and JSON as github.sh; like it, does not abort on failure.
tera_git_rebase() {
  if [ "${1:-}" != "--onto" ] || [ -z "${2:-}" ]; then
    printf '{"ok":false,"reason":"usage_error","detail":"expected --onto <base>","operation":"rebase"}\n'
    return 1
  fi
  local base="$2"
  tera_log "git.rebase" "base=$base" >&2
  local out
  if ! out=$(git rebase "$base" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$out")
    printf '{"ok":false,"reason":"rebase_failed","detail":"%s","operation":"rebase"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"rebase","base":"%s"}\n' "$base"
}

# branch_push is a local git operation — succeeds even without a host adapter.
tera_git_branch_push() {
  local branch="${1:-}"
  tera_log "git.branch_push.noop" "branch=$branch" >&2
  printf '{"ok":true,"operation":"branch_push","reason":"noop","branch":"%s"}\n' "$branch"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
