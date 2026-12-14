#!/usr/bin/env bash
# Fake git adapter for the loop tests (publish, run-until-merged, merge queue). Behavior is
# driven entirely by env vars the test sets — no network calls, no real
# git host. Not a shipped adapter; lives under tests/loop/fixtures/.
set -euo pipefail

tera_git_branch_push() {
  local branch="$1"
  local lease="${2:-}"
  if [ "${FAKE_PUSH_FAIL:-}" = "1" ]; then
    # git's own last lines, a token among them, as github.sh passes them on; built here so no token-shaped literal is committed.
    local token; token="ghp_$(printf 'N%.0s' $(seq 36))"
    printf '{"ok":false,"reason":"git_push_failed","detail":"To https://github.com/o/r.git\\n ! [remote rejected] unit/KT-204 -> unit/KT-204 (refusing to allow a GitHub App to create or update workflow without workflows permission)\\nerror: failed to push some refs with %s","operation":"branch_push"}\n' "$token"
    return 1
  fi
  # FAKE_REAL_PUSH=1: really push to `origin` (a bare repo the test owns),
  # honouring --force-with-lease=<sha> exactly as github.sh does.
  if [ "${FAKE_REAL_PUSH:-}" = "1" ]; then
    local -a push_args=(origin "$branch")
    if [ -n "$lease" ]; then push_args=("--force-with-lease=refs/heads/${branch}:${lease#--force-with-lease=}" origin "$branch"); fi
    local out
    if ! out=$(git push "${push_args[@]}" 2>&1); then
      printf '{"ok":false,"reason":"git_push_failed","detail":%s,"operation":"branch_push"}\n' "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"
      return 1
    fi
  fi
  printf '{"ok":true,"operation":"branch_push","branch":"%s"}\n' "$branch"
}

tera_git_pr_list_for_branch() {
  local branch="$1"
  if [ "${FAKE_NOT_CONFIGURED:-}" = "1" ]; then
    printf '{"ok":false,"reason":"not_configured","operation":"pr_list_for_branch"}\n'
    return 0
  fi
  if [ -n "${FAKE_EXISTING_PR_NUMBER:-}" ]; then
    printf '{"ok":true,"operation":"pr_list_for_branch","branch":"%s","prs":[{"number":%s,"state":"OPEN","title":"x","url":"%s"}]}\n' \
      "$branch" "$FAKE_EXISTING_PR_NUMBER" "${FAKE_EXISTING_PR_URL:-http://example.com/pr}"
    return 0
  fi
  printf '{"ok":true,"operation":"pr_list_for_branch","branch":"%s","prs":[]}\n' "$branch"
}

tera_git_pr_create() {
  # shellcheck disable=SC2034  # the contract's arguments, named as the real adapter names them; the fake answers without title and body
  local base="$1" head="$2" title="$3" body="$4"
  if [ "${FAKE_CREATE_FAIL:-}" = "1" ]; then
    printf '{"ok":false,"reason":"gh_pr_create_failed","operation":"pr_create"}\n'
    return 1
  fi
  printf '{"ok":true,"operation":"pr_create","pr_number":%s,"url":"%s"}\n' \
    "${FAKE_NEW_PR_NUMBER:-42}" "${FAKE_NEW_PR_URL:-http://example.com/new-pr}"
}

tera_git_pr_checks() {
  local pr="$1" head="${2:-}"
  local state_file="${FAKE_STATE_DIR:-/tmp}/poll_count_${pr}"
  local count=0
  if [ -f "$state_file" ]; then count=$(cat "$state_file"); fi
  echo $((count + 1)) > "$state_file"
  printf '%s\n' "$head" >> "${FAKE_STATE_DIR:-/tmp}/pr_checks_heads_${pr}"

  # The PR still shows its previous head for the first FAKE_STALE_POLLS polls.
  if [ "$count" -lt "${FAKE_STALE_POLLS:-0}" ]; then
    printf '{"ok":true,"operation":"pr_checks","pr_number":%s,"checks":[],"stale":true}\n' "$pr"
    return 0
  fi

  # The host fails to answer the first FAKE_UNREADABLE_POLLS polls, as a 502 or a rate limit does.
  if [ "$count" -lt "${FAKE_UNREADABLE_POLLS:-0}" ]; then
    printf '{"ok":false,"reason":"http_error","detail":"502 Bad Gateway","operation":"pr_checks"}\n'
    return 1
  fi

  if [ "${FAKE_CHECKS_NOT_CONFIGURED:-}" = "1" ]; then
    printf '{"ok":false,"reason":"not_configured","operation":"pr_checks"}\n'
    return 0
  fi

  local checks_json
  checks_json=$(python3 -c "
import json, os
seq = json.loads(os.environ.get('FAKE_PR_CHECKS_SEQUENCE', '[[]]'))
idx = min($count, len(seq) - 1)
print(json.dumps(seq[idx]))
")
  printf '{"ok":true,"operation":"pr_checks","pr_number":%s,"checks":%s}\n' "$pr" "$checks_json"
}

tera_git_pr_merge() {
  local pr="$1"
  local strategy="$2"
  shift 2
  local match="" auto=false
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --match-head-commit) match="$2"; shift 2 ;;
      --auto) auto=true; shift ;;
      *) shift ;;
    esac
  done
  # The "host" PR head: the remote branch head in the test's bare origin.
  local remote_head=""
  if [ -n "${FAKE_PR_BRANCH:-}" ]; then
    remote_head=$(git ls-remote origin "refs/heads/${FAKE_PR_BRANCH}" 2>/dev/null | cut -f1)
  fi
  if [ -n "${FAKE_MERGE_MARKER_FILE:-}" ]; then
    printf 'pr=%s strategy=%s match=%s auto=%s remote_head=%s\n' "$pr" "$strategy" "$match" "$auto" "$remote_head" >> "$FAKE_MERGE_MARKER_FILE"
  fi
  if [ "${FAKE_MERGE_FAIL:-}" = "1" ]; then
    printf '{"ok":false,"reason":"gh_pr_merge_failed","operation":"pr_merge"}\n'
    return 1
  fi
  # FAKE_MERGE_REFUSAL: the host's own words for a merge it refuses (a review required, a branch policy).
  if [ -n "${FAKE_MERGE_REFUSAL:-}" ]; then
    printf '{"ok":false,"reason":"gh_pr_merge_failed","detail":"%s","operation":"pr_merge"}\n' "$FAKE_MERGE_REFUSAL"
    return 1
  fi
  # Like gh --match-head-commit: refuse unless the PR head is exactly <sha>.
  if [ -n "$match" ] && [ -n "$remote_head" ] && [ "$match" != "$remote_head" ]; then
    printf '{"ok":false,"reason":"head_mismatch","operation":"pr_merge"}\n'
    return 1
  fi
  if [ "$auto" = true ]; then
    printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s","enqueued":true}\n' "$pr" "$strategy"
    return 0
  fi
  if [ -n "${FAKE_MERGE_COMMIT:-}" ]; then
    printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s","merge_commit":"%s"}\n' "$pr" "$strategy" "$FAKE_MERGE_COMMIT"
    return 0
  fi
  printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s"}\n' "$pr" "$strategy"
}

# Real `git rebase` in cwd (the unit worktree), like github.sh — including
# NOT aborting on failure. FAKE_REBASE_FAIL_COUNT=N makes the first N calls
# fail as a conflict: a real rebase is started with a sequence editor that
# stops at the first commit (`edit`), leaving the worktree mid-rebase.
tera_git_rebase() {
  if [ "${1:-}" != "--onto" ] || [ -z "${2:-}" ]; then
    printf '{"ok":false,"reason":"usage_error","operation":"rebase"}\n'
    return 1
  fi
  local base="$2"
  local calls_file="${FAKE_STATE_DIR:-/tmp}/rebase_calls"
  local count=0
  if [ -f "$calls_file" ]; then count=$(wc -l < "$calls_file" | tr -d ' '); fi
  printf 'base=%s\n' "$base" >> "$calls_file"
  if [ "${FAKE_REBASE_NOT_CONFIGURED:-}" = "1" ]; then
    printf '{"ok":false,"reason":"not_configured","operation":"rebase"}\n'
    return 0
  fi
  if [ "${FAKE_REBASE_ERROR:-}" = "1" ]; then
    printf '{"ok":false,"reason":"rebase_failed","detail":"error: cannot rebase: You have unstaged changes.\\nerror: Please commit or stash them.","operation":"rebase"}\n'
    return 1
  fi
  # FAKE_REBASE_CORRUPT=1: fail mid-rebase with state git cannot abort, so
  # the caller's own `git rebase --abort` fails too.
  if [ "${FAKE_REBASE_CORRUPT:-}" = "1" ]; then
    GIT_SEQUENCE_EDITOR="sed -i.bak -e '1s/^pick/edit/'" git rebase -i "$base" >/dev/null 2>&1 || true
    rm -f "$(git rev-parse --git-path rebase-merge)/head-name" "$(git rev-parse --git-path rebase-merge)/orig-head"
    printf '{"ok":false,"reason":"rebase_failed","operation":"rebase"}\n'
    return 1
  fi
  if [ "$count" -lt "${FAKE_REBASE_FAIL_COUNT:-0}" ]; then
    GIT_SEQUENCE_EDITOR="sed -i.bak -e '1s/^pick/edit/'" git rebase -i "$base" >/dev/null 2>&1 || true
    printf '{"ok":false,"reason":"rebase_failed","operation":"rebase"}\n'
    return 1
  fi
  if ! git rebase "$base" >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"rebase_failed","operation":"rebase"}\n'
    return 1
  fi
  printf '{"ok":true,"operation":"rebase","base":"%s"}\n' "$base"
}

# FAKE_CHECK_RUNS_SEQUENCE: a JSON list of check-run lists, one per call
# (the last repeats); "HEAD" as a head_sha stands for the commit asked about.
tera_git_commit_check_runs() {
  local sha="$1"
  if [ "${FAKE_CHECK_RUNS_NOT_CONFIGURED:-}" = "1" ]; then
    printf '{"ok":false,"reason":"not_configured","operation":"commit_check_runs"}\n'
    return 0
  fi
  local state_file="${FAKE_STATE_DIR:-/tmp}/check_runs_calls"
  local count=0
  if [ -f "$state_file" ]; then count=$(cat "$state_file"); fi
  echo $((count + 1)) > "$state_file"
  local runs
  runs=$(FAKE_SHA="$sha" FAKE_IDX="$count" python3 -c "
import json, os
seq = json.loads(os.environ.get('FAKE_CHECK_RUNS_SEQUENCE', '[[]]'))
runs = seq[min(int(os.environ['FAKE_IDX']), len(seq) - 1)]
for r in runs:
    if r.get('head_sha') == 'HEAD': r['head_sha'] = os.environ['FAKE_SHA']
print(json.dumps(runs))
")
  printf '{"ok":true,"operation":"commit_check_runs","commit":"%s","check_runs":%s}\n' "$sha" "$runs"
}

tera_git_check_run_log() {
  printf '{"ok":true,"operation":"check_run_log","available":false}\n'
}

fn="$1"; shift
"$fn" "$@"
