#!/usr/bin/env bash
# git=github — wraps the `gh` CLI for all PR and branch operations.
#
# Required env vars:
#   GH_TOKEN  — GitHub personal access token (or gh auth login must be done)
#   GH_REPO   — owner/repo in owner/repo format (falls back to gh's auto-detect)
#
# See adapters/git/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

# _gh_require_token — fail fast if GH_TOKEN is absent and gh has no cached
# credentials. gh itself handles auth; we only check for an explicit token
# to give a clear structured error before any gh call.
_gh_require_env() {
  if ! command -v gh >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"gh_cli_not_found","operation":"%s"}\n' "$1"
    return 1
  fi
  return 0
}

# tera_git_pr_create <base_branch> <head_branch> <title> <body>
# Creates a PR and returns {"ok":true,"pr_number":N,"url":"..."}
tera_git_pr_create() {
  local base="$1"
  local head="$2"
  local title="$3"
  local body="$4"

  _gh_require_env "pr_create" || return 1

  tera_log "git.pr_create" "base=$base" "head=$head" "title=$title" >&2

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  # gh pr create has no --json; on success it prints the new PR's URL, whose last segment is its number.
  local raw
  if ! raw=$(gh pr create \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --base "$base" \
      --head "$head" \
      --title "$title" \
      --body "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_create_failed","detail":"%s","operation":"pr_create"}\n' "$escaped"
    return 1
  fi

  local url number
  url=$(printf '%s\n' "$raw" | grep -Eo 'https://[^[:space:]]+/pull/[0-9]+' | tail -n 1 || true)
  number="${url##*/}"
  if [ -z "$url" ]; then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_create_unparseable","detail":"%s","operation":"pr_create"}\n' "$escaped"
    return 1
  fi

  tera_log "git.pr_create.ok" "pr_number=$number" >&2
  printf '{"ok":true,"operation":"pr_create","pr_number":%s,"url":"%s"}\n' "$number" "$url"
}

# tera_git_pr_get <pr_number>
# Returns PR status JSON including number, state, title, mergeable, checks.
tera_git_pr_get() {
  local pr="$1"

  _gh_require_env "pr_get" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw
  if ! raw=$(gh pr view "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --json "number,state,title,url,mergeable,baseRefName,headRefName,isDraft,statusCheckRollup" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_view_failed","detail":"%s","operation":"pr_get"}\n' "$escaped"
    return 1
  fi

  # Wrap in ok envelope, preserving the full gh JSON payload.
  printf '{"ok":true,"operation":"pr_get","pr":%s}\n' "$raw"
}

# tera_git_pr_merge <pr_number> <strategy> [--delete-branch] [--match-head-commit <sha>] [--auto]
# strategy ∈ squash | merge | rebase. --match-head-commit makes the host
# refuse the merge unless the PR head is exactly <sha>; --auto enqueues
# into the host's merge queue instead of merging now.
tera_git_pr_merge() {
  local pr="$1"
  local strategy="$2"
  shift 2

  _gh_require_env "pr_merge" || return 1

  case "$strategy" in
    squash|merge|rebase) ;;
    *)
      printf '{"ok":false,"reason":"invalid_strategy","strategy":"%s","operation":"pr_merge"}\n' "$strategy"
      return 1
      ;;
  esac

  local -a extra_args=()
  local auto=false
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --delete-branch) extra_args+=(--delete-branch); shift ;;
      --auto) extra_args+=(--auto); auto=true; shift ;;
      --match-head-commit)
        if [ "$#" -lt 2 ]; then
          printf '{"ok":false,"reason":"usage_error","detail":"--match-head-commit needs a sha","operation":"pr_merge"}\n'
          return 1
        fi
        extra_args+=(--match-head-commit "$2"); shift 2 ;;
      *)
        printf '{"ok":false,"reason":"usage_error","detail":"unknown option","operation":"pr_merge"}\n'
        return 1
        ;;
    esac
  done

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  # A repository allows only some merge methods (a consumer project: merge commits only): the asked-for one when it is allowed, else the first that is.
  local requested="$strategy" allowed=""
  allowed=$(gh api "${repo_args[@]+"${repo_args[@]}"}" "repos/{owner}/{repo}" \
      --jq '[(if .allow_squash_merge then "squash" else empty end), (if .allow_merge_commit then "merge" else empty end), (if .allow_rebase_merge then "rebase" else empty end)] | join(" ")' 2>/dev/null) || allowed=""
  if [ -n "$allowed" ]; then
    case " $allowed " in
      *" $strategy "*) ;;
      *) strategy="${allowed%% *}" ;;
    esac
  fi

  tera_log "git.pr_merge" "pr=$pr" "strategy=$strategy" "requested=$requested" "auto=$auto" >&2

  local raw
  if ! raw=$(gh pr merge "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      "--${strategy}" \
      "${extra_args[@]+"${extra_args[@]}"}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_merge_failed","detail":"%s","operation":"pr_merge"}\n' "$escaped"
    return 1
  fi

  if [ "$auto" = true ]; then
    tera_log "git.pr_merge.enqueued" "pr=$pr" >&2
    printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s","enqueued":true}\n' "$pr" "$strategy"
    return 0
  fi

  local merge_commit
  merge_commit=$(gh pr view "$pr" "${repo_args[@]+"${repo_args[@]}"}" --json mergeCommit --jq '.mergeCommit.oid // ""' 2>/dev/null || true)
  tera_log "git.pr_merge.ok" "pr=$pr" >&2
  if [ -n "$merge_commit" ]; then
    printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s","merge_commit":"%s"}\n' "$pr" "$strategy" "$merge_commit"
  else
    printf '{"ok":true,"operation":"pr_merge","pr_number":%s,"strategy":"%s"}\n' "$pr" "$strategy"
  fi
}

# tera_git_pr_add_comment <pr_number> <body>
# tera_git_pr_update_body <pr> <body>
# Replaces the PR's description (the end-of-run report) and returns
# {"ok":true,"operation":"pr_update_body","pr_number":N}.
tera_git_pr_update_body() {
  local pr="$1"
  local body="$2"

  _gh_require_env "pr_update_body" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "git.pr_update_body" "pr=$pr" >&2

  local raw
  if ! raw=$(gh pr edit "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --body "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_edit_failed","detail":"%s","operation":"pr_update_body"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_update_body","pr_number":%s}\n' "$pr"
}

tera_git_pr_add_comment() {
  local pr="$1"
  local body="$2"

  _gh_require_env "pr_add_comment" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "git.pr_add_comment" "pr=$pr" >&2

  local raw
  if ! raw=$(gh pr comment "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --body "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_comment_failed","detail":"%s","operation":"pr_add_comment"}\n' "$escaped"
    return 1
  fi

  # gh pr comment has no --json; on success it prints the comment's URL.
  local comment_url
  comment_url=$(printf '%s\n' "$raw" | grep -Eo 'https://[^[:space:]]+' | tail -n 1 || true)

  printf '{"ok":true,"operation":"pr_add_comment","pr_number":%s,"url":"%s"}\n' "$pr" "$comment_url"
}

# tera_git_pr_close <pr_number> <comment>
# Closes the pull request with the comment saying why (a ticket
# given back). The branch is kept, for anyone who wants the work.
tera_git_pr_close() {
  local pr="$1"
  local comment="$2"

  _gh_require_env "pr_close" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "git.pr_close" "pr=$pr" >&2

  local raw
  if ! raw=$(gh pr close "$pr" "${repo_args[@]+"${repo_args[@]}"}" --comment "$comment" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_close_failed","detail":"%s","operation":"pr_close"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"pr_close","pr":"%s"}\n' "$(tera_json_escape "$pr")"
}

# tera_git_branch_push <branch>
# Pushes a local branch to origin.
tera_git_branch_push() {
  local branch="$1"
  local lease=""
  if [ "$#" -ge 2 ]; then
    case "$2" in
      --force-with-lease=*) lease="${2#--force-with-lease=}" ;;
      *)
        printf '{"ok":false,"reason":"usage_error","detail":"expected --force-with-lease=<sha>","operation":"branch_push"}\n'
        return 1
        ;;
    esac
  fi

  tera_log "git.branch_push" "branch=$branch" "lease=$lease" >&2

  # A lease only overwrites the remote branch if it still points at the
  # sha we last saw — never a blind force push.
  local -a push_args=(origin "$branch")
  if [ -n "$lease" ]; then
    push_args=("--force-with-lease=refs/heads/${branch}:${lease}" origin "$branch")
  fi

  local out
  if ! out=$(git push "${push_args[@]}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$out")
    printf '{"ok":false,"reason":"git_push_failed","detail":"%s","operation":"branch_push"}\n' "$escaped"
    return 1
  fi

  tera_log "git.branch_push.ok" "branch=$branch" >&2
  printf '{"ok":true,"operation":"branch_push","branch":"%s"}\n' "$branch"
}

# tera_git_branch_exists <branch>
# Returns {"ok":true,"exists":true/false,"branch":"..."}.
# Uses git ls-remote so it works without gh credentials.
tera_git_branch_exists() {
  local branch="$1"

  tera_log "git.branch_exists" "branch=$branch" >&2

  local ref
  ref=$(git ls-remote --heads origin "refs/heads/${branch}" 2>/dev/null || true)
  if [ -n "$ref" ]; then
    printf '{"ok":true,"operation":"branch_exists","branch":"%s","exists":true}\n' "$branch"
  else
    printf '{"ok":true,"operation":"branch_exists","branch":"%s","exists":false}\n' "$branch"
  fi
}

# tera_git_pr_list_open <base_branch>
# Lists open PRs targeting base_branch.
tera_git_pr_list_open() {
  local base="$1"

  _gh_require_env "pr_list_open" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw
  if ! raw=$(gh pr list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --base "$base" \
      --state open \
      --json "number,title,url,headRefName,isDraft" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_list_failed","detail":"%s","operation":"pr_list_open"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_list_open","base":"%s","prs":%s}\n' "$base" "$raw"
}

# tera_git_pr_view <pr> <fields_csv>
# Returns PR fields as JSON. fields_csv is passed straight to gh --json.
tera_git_pr_view() {
  local pr="$1"
  local fields_csv="$2"

  _gh_require_env "pr_view" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw
  if ! raw=$(gh pr view "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --json "$fields_csv" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_view_failed","detail":"%s","operation":"pr_view"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_view","pr":%s}\n' "$raw"
}

# tera_git_pr_checks <pr> [head_sha]
# Returns CI check status for a PR. With <head_sha>, the commit just pushed,
# a PR still showing another head reports no checks and "stale":true.
tera_git_pr_checks() {
  local pr="$1"
  local head="${2:-}"

  _gh_require_env "pr_checks" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  # Right after a push the pull request can still show its previous head and that head's checks (ACQA-124):
  # until it shows the commit pushed, there is nothing about that commit to report.
  if [ -n "$head" ]; then
    local shown
    if ! shown=$(gh pr view "$pr" "${repo_args[@]+"${repo_args[@]}"}" --json headRefOid --jq .headRefOid 2>&1); then
      local escaped; escaped=$(tera_json_escape "$shown")
      printf '{"ok":false,"reason":"gh_pr_view_failed","detail":"%s","operation":"pr_checks"}\n' "$escaped"
      return 1
    fi
    if [ "$shown" != "$head" ]; then
      printf '{"ok":true,"operation":"pr_checks","pr_number":%s,"checks":[],"stale":true}\n' "$pr"
      return 0
    fi
  fi

  local raw rc=0
  # `state` is the host's raw state (SUCCESS, IN_PROGRESS, ...); `bucket` is the
  # normalised pass|fail|pending|skipping|cancel the contract reports as `state`,
  # a cancelled run as `cancelled` (a run cancelled for a newer one says nothing of
  # the change; ADR-097), with the workflow that ran it.
  # gh exits non-zero while checks fail (1) or are pending (8) but still prints the JSON.
  raw=$(gh pr checks "$pr" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --json "name,bucket,link,workflow" \
      --jq '[.[] | {name, state: (if .bucket == "cancel" then "cancelled" else .bucket end), link} + (if (.workflow // "") != "" then {workflow} else {} end)]' 2>&1) || rc=$?
  # A PR whose checks have not registered yet has none to report.
  if [ "$rc" -ne 0 ] && printf '%s' "$raw" | grep -q "no checks reported"; then
    raw="[]"
  elif [ "$rc" -ne 0 ] && [ "${raw#\[}" = "$raw" ]; then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_checks_failed","detail":"%s","operation":"pr_checks"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_checks","pr_number":%s,"checks":%s}\n' "$pr" "$raw"
}

# tera_git_pr_list <filter_csv>
# Lists PRs with a gh-compatible filter string (e.g. "state=open,base=main").
# tera_git_commit_check_runs <commit_sha>
# Every check run GitHub holds for one commit (all pages), as the host
# reported it: {"ok":true,"operation":"commit_check_runs","commit":"<sha>","check_runs":[...]}.
tera_git_commit_check_runs() {
  local sha="$1"

  _gh_require_env "commit_check_runs" || return 1
  tera_log "git.commit_check_runs" "commit=$sha" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local raw
  if ! raw=$(gh api --paginate \
      -H "Accept: application/vnd.github+json" \
      "repos/${repo}/commits/${sha}/check-runs?per_page=100" \
      --jq '.check_runs[] | {id, name, head_sha, status, conclusion, started_at, completed_at, details_url, html_url, app: (.app.slug // null), output: {title: .output.title, summary: .output.summary, text: .output.text}}' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_check_runs_failed", "detail": sys.argv[1][:500], "operation": "commit_check_runs"}))' "$raw"
    return 1
  fi

  printf '%s' "$raw" | python3 -c '
import json, sys
runs = [json.loads(line) for line in sys.stdin.read().splitlines() if line.strip()]
print(json.dumps({"ok": True, "operation": "commit_check_runs", "commit": sys.argv[1], "check_runs": runs}))
' "$sha"
}

# tera_git_commit_statuses <commit_sha>
# The newest status each context reported for one commit, as GitHub's
# combined status holds them: the way Jenkins, CircleCI, Azure DevOps and
# other CI outside GitHub's checks report:
# {"ok":true,"operation":"commit_statuses","commit":"<sha>","statuses":[{"context","state","description","target_url","updated_at"}]}.
tera_git_commit_statuses() {
  local sha="$1"

  _gh_require_env "commit_statuses" || return 1
  tera_log "git.commit_statuses" "commit=$sha" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local raw
  if ! raw=$(gh api \
      -H "Accept: application/vnd.github+json" \
      "repos/${repo}/commits/${sha}/status?per_page=100" \
      --jq '.statuses[] | {context, state, description, target_url, updated_at}' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_statuses_failed", "detail": sys.argv[1][:500], "operation": "commit_statuses"}))' "$raw"
    return 1
  fi

  printf '%s' "$raw" | python3 -c '
import json, sys
statuses = [json.loads(line) for line in sys.stdin.read().splitlines() if line.strip()]
print(json.dumps({"ok": True, "operation": "commit_statuses", "commit": sys.argv[1], "statuses": statuses}))
' "$sha"
}

# tera_git_check_run_log <check_run_id> <output_path> [failure_path]
# Writes the check run's log to <output_path>. GitHub serves logs only for
# Actions jobs; any other check reports available:false and writes nothing.
# With <failure_path>, the output of the step that failed is written there
# too: a job's log ends with its service containers' teardown, so
# its tail is not where the failure is.
tera_git_check_run_log() {
  local id="$1"
  local output_path="$2"
  local failure_path="${3:-}"

  _gh_require_env "check_run_log" || return 1
  tera_log "git.check_run_log" "check_run=$id" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  if ! gh api "repos/${repo}/actions/jobs/${id}/logs" > "$output_path" 2>/dev/null; then
    rm -f "$output_path"
    printf '{"ok":true,"operation":"check_run_log","check_run_id":%s,"available":false,"failure":false}\n' "$id"
    return 0
  fi
  local failure=false
  if [ -n "$failure_path" ] && _gh_failed_step "$output_path" "$failure_path"; then failure=true; fi
  printf '{"ok":true,"operation":"check_run_log","check_run_id":%s,"available":true,"failure":%s}\n' "$id" "$failure"
}

# tera_git_check_run_annotations <check_run_id>
# The host's own notes on a check run (ADR-097): why a job failed when it has no
# log, above all a job the host never started (a billing or spending limit).
# Returns {"ok":true,"operation":"check_run_annotations","annotations":[{"level","message"}]}.
tera_git_check_run_annotations() {
  local id="$1"
  _gh_require_env "check_run_annotations" || return 1
  tera_log "git.check_run_annotations" "check_run=$id" >&2
  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local raw
  if ! raw=$(gh api "repos/${repo}/check-runs/${id}/annotations" --jq '[.[] | {level: .annotation_level, message: .message}]' 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_api_failed","detail":"%s","operation":"check_run_annotations"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"check_run_annotations","check_run_id":%s,"annotations":%s}\n' "$id" "$raw"
}

# _gh_failed_step <log_path> <out_path>
# The failed step's lines of an Actions job log, timestamps dropped: from the
# step's "##[group]Run" header to its last ##[error] line, or everything before
# the first ##[error] when the log marks no steps. Exits 1, writing nothing,
# when the log has no ##[error] line.
_gh_failed_step() {
  python3 - "$1" "$2" <<'PY'
import re, sys
stamp = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z ?")
lines = [stamp.sub("", l) for l in open(sys.argv[1], encoding="utf-8", errors="replace").read().splitlines()]
is_step = lambda l: l.startswith("##[group]Run ")
first = next((i for i, l in enumerate(lines) if l.startswith("##[error]")), None)
if first is None:
    sys.exit(1)
start = next((i for i in range(first, -1, -1) if is_step(lines[i])), 0)
nxt = next((i for i in range(first + 1, len(lines)) if is_step(lines[i])), len(lines))
last = max(i for i in range(first, nxt) if lines[i].startswith("##[error]"))
open(sys.argv[2], "w", encoding="utf-8").write("\n".join(lines[start:last + 1]) + "\n")
PY
}

# tera_git_job_steps <job_id>
# Each step of an Actions job with its conclusion (ADR-066 D10): a
# failing CI check is compared with the base's run of it step by step. A
# check run of GitHub Actions has its job's id.
tera_git_job_steps() {
  local id="$1"

  _gh_require_env "job_steps" || return 1
  tera_log "git.job_steps" "job=$id" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local raw
  if ! raw=$(gh api "repos/${repo}/actions/jobs/${id}" --jq '[.steps[] | {name, conclusion}]' 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_job_failed","detail":"%s","operation":"job_steps"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"job_steps","job_id":%s,"steps":%s}\n' "$id" "$raw"
}

# tera_git_run_failed_jobs <run_id>
# The jobs of one Actions workflow run that did not succeed (failure,
# timed_out, cancelled), each with its id (which is its check run's id, for
# tera_git_check_run_log), name and link: a ticket that names a run
# is read down to the jobs that failed in it.
tera_git_run_failed_jobs() {
  local id="$1"

  _gh_require_env "run_failed_jobs" || return 1
  tera_log "git.run_failed_jobs" "run=$id" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local raw
  if ! raw=$(gh api --paginate "repos/${repo}/actions/runs/${id}/jobs?per_page=100" \
      --jq '[.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled") | {id, name, conclusion, html_url}]' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_run_jobs_failed", "detail": sys.argv[1][:500], "operation": "run_failed_jobs"}))' "$raw"
    return 1
  fi
  printf '%s' "$raw" | python3 -c '
import json, sys
jobs = []
for chunk in sys.stdin.read().splitlines():
    if chunk.strip():
        jobs += json.loads(chunk)
print(json.dumps({"ok": True, "operation": "run_failed_jobs", "run_id": int(sys.argv[1]), "jobs": jobs}))
' "$id"
}

# tera_git_pr_context <number>
# What a pull request says and what failed on it: title, state,
# description, head commit, and its failed check runs (each with the id
# tera_git_check_run_log takes), so a ticket that links it is read, not
# only pointed at.
tera_git_pr_context() {
  local n="$1"

  _gh_require_env "pr_context" || return 1
  tera_log "git.pr_context" "pr=$n" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local pr
  if ! pr=$(gh api "repos/${repo}/pulls/${n}" --jq '{number, title, body, state, merged, head_sha: .head.sha}' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_pr_failed", "detail": sys.argv[1][:500], "operation": "pr_context"}))' "$pr"
    return 1
  fi
  local sha
  sha=$(printf '%s' "$pr" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("head_sha") or "")')
  local failed="[]"
  if [ -n "$sha" ]; then
    failed=$(gh api --paginate "repos/${repo}/commits/${sha}/check-runs?per_page=100" \
      --jq '[.check_runs[] | select(.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled") | {id, name, conclusion, html_url}]' 2>/dev/null \
      | python3 -c '
import json, sys
out = []
for line in sys.stdin.read().splitlines():
    if line.strip():
        out += json.loads(line)
print(json.dumps(out))
' || printf '[]')
  fi
  printf '%s' "$pr" | FAILED="$failed" python3 -c '
import json, os, sys
pr = json.load(sys.stdin)
pr["failed_checks"] = json.loads(os.environ["FAILED"] or "[]")
print(json.dumps({"ok": True, "operation": "pr_context", **pr}))
'
}

# tera_git_issue_context <number>
# An issue as the ticket links it: title, state, labels, description
# and its last five comments.
tera_git_issue_context() {
  local n="$1"

  _gh_require_env "issue_context" || return 1
  tera_log "git.issue_context" "issue=$n" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local issue
  if ! issue=$(gh api "repos/${repo}/issues/${n}" --jq '{number, title, body, state, labels: [.labels[].name]}' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_issue_failed", "detail": sys.argv[1][:500], "operation": "issue_context"}))' "$issue"
    return 1
  fi
  local comments
  comments=$(gh api "repos/${repo}/issues/${n}/comments?per_page=100" --jq '[.[-5:][] | {author: .user.login, body}]' 2>/dev/null || printf '[]')
  printf '%s' "$issue" | COMMENTS="$comments" python3 -c '
import json, os, sys
issue = json.load(sys.stdin)
try:
    issue["comments"] = json.loads(os.environ["COMMENTS"] or "[]")
except ValueError:
    issue["comments"] = []
print(json.dumps({"ok": True, "operation": "issue_context", **issue}))
'
}

# tera_git_commit_pull_head <commit_sha>
# The pull request that was merged as <commit_sha> (its merge commit), with
# the head it merged and that head's tree: a merge commit has no CI run of its
# own, and the merged head with the same tree is the same code
# (ADR-066 D8). found:false when no merged pull request made it.
tera_git_commit_pull_head() {
  local sha="$1"

  _gh_require_env "commit_pull_head" || return 1
  tera_log "git.commit_pull_head" "commit=$sha" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local pull
  if ! pull=$(gh api "repos/${repo}/commits/${sha}/pulls" --jq "[.[] | select(.merge_commit_sha == \"${sha}\")][0] | if . == null then \"\" else \"\(.number) \(.head.sha)\" end" 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_commit_pulls_failed", "detail": sys.argv[1][:500], "operation": "commit_pull_head"}))' "$pull"
    return 1
  fi
  if [ -z "$pull" ]; then
    printf '{"ok":true,"operation":"commit_pull_head","found":false}\n'
    return 0
  fi
  local number="${pull%% *}" head="${pull##* }" tree
  if ! tree=$(gh api "repos/${repo}/git/commits/${head}" --jq '.tree.sha' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_commit_failed", "detail": sys.argv[1][:500], "operation": "commit_pull_head"}))' "$tree"
    return 1
  fi
  printf '{"ok":true,"operation":"commit_pull_head","found":true,"pr_number":%s,"head_sha":"%s","head_tree":"%s"}\n' "$number" "$head" "$tree"
}

# tera_git_run_artifact <details_url> <artifact_name> <output_dir>
# Downloads the artifact <artifact_name> of the Actions run a check run
# belongs to (its details_url names the run) into <output_dir>. A check run
# that is not an Actions job, or a run without that artifact, reports
# available:false and writes nothing.
tera_git_run_artifact() {
  local details_url="$1" name="$2" output_dir="$3"

  _gh_require_env "run_artifact" || return 1
  tera_log "git.run_artifact" "artifact=$name" >&2

  local run_id
  run_id=$(printf '%s' "$details_url" | sed -n 's#.*/actions/runs/\([0-9][0-9]*\).*#\1#p')
  if [ -z "$run_id" ]; then
    printf '{"ok":true,"operation":"run_artifact","available":false,"detail":"not an Actions run"}\n'
    return 0
  fi
  local repo_flag=()
  [ -z "${GH_REPO:-}" ] || repo_flag=(-R "$GH_REPO")
  local raw
  # ${arr[@]+...}: bash 3.2 (macOS) treats an empty array as unbound under set -u.
  if raw=$(gh run download "$run_id" -n "$name" -D "$output_dir" ${repo_flag[@]+"${repo_flag[@]}"} 2>&1); then
    printf '{"ok":true,"operation":"run_artifact","run_id":%s,"available":true}\n' "$run_id"
    return 0
  fi
  # A run that uploaded no such artifact is an answer, not a failure of the host.
  if printf '%s' "$raw" | grep -qi "no valid artifacts\|no artifact\|not found"; then
    printf '{"ok":true,"operation":"run_artifact","run_id":%s,"available":false,"detail":"the run has no artifact %s"}\n' "$run_id" "$name"
    return 0
  fi
  python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_run_download_failed", "detail": sys.argv[1][:500], "operation": "run_artifact"}))' "$raw"
  return 1
}

# tera_git_check_run_publish <commit_sha> <name> <conclusion> <summary_md_path> <details_url>
# Creates a completed check run on the commit. <conclusion> is passed through
# verbatim (the certifier sends only success|failure); the summary is read
# from a file because it is multi-line markdown.
tera_git_check_run_publish() {
  local sha="$1" name="$2" conclusion="$3" summary_path="$4" details_url="$5"

  _gh_require_env "check_run_publish" || return 1
  tera_log "git.check_run_publish" "commit=$sha" "name=$name" "conclusion=$conclusion" >&2

  local repo="${GH_REPO:-}"; [ -n "$repo" ] || repo="{owner}/{repo}"
  local body
  body=$(python3 -c '
import json, sys
sha, name, conclusion, summary_path, details_url = sys.argv[1:6]
summary = open(summary_path, encoding="utf-8").read()
title = summary.splitlines()[0].lstrip("# ").strip() if summary else name
payload = {"name": name, "head_sha": sha, "status": "completed", "conclusion": conclusion,
           "output": {"title": title[:255], "summary": summary[:65535]}}
if details_url:
    payload["details_url"] = details_url
print(json.dumps(payload))
' "$sha" "$name" "$conclusion" "$summary_path" "$details_url")

  local raw
  if raw=$(printf '%s' "$body" | gh api -X POST "repos/${repo}/check-runs" --input - --jq '{id, html_url}' 2>&1); then
    printf '%s' "$raw" | python3 -c '
import json, sys
r = json.load(sys.stdin)
print(json.dumps({"ok": True, "operation": "check_run_publish", "kind": "check_run", "check_run_id": r.get("id"), "html_url": r.get("html_url")}))
'
    return 0
  fi

  # Only GitHub App tokens may create check runs; a personal token gets 403.
  # Fall back to a commit status under the same context name.
  case "$raw" in
    *"HTTP 403"*|*"Resource not accessible"*) ;;
    *)
      python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_check_run_publish_failed", "detail": sys.argv[1][:500], "operation": "check_run_publish"}))' "$raw"
      return 1 ;;
  esac
  local state="failure"
  [ "$conclusion" = "success" ] && state="success"
  local status_body
  status_body=$(python3 -c '
import json, sys
state, name, summary_path, details_url = sys.argv[1:5]
summary = open(summary_path, encoding="utf-8").read()
title = summary.splitlines()[0].lstrip("# ").strip() if summary else name
payload = {"state": state, "context": name, "description": title[:140]}
if details_url:
    payload["target_url"] = details_url
print(json.dumps(payload))
' "$state" "$name" "$summary_path" "$details_url")
  if ! raw=$(printf '%s' "$status_body" | gh api -X POST "repos/${repo}/statuses/${sha}" --input - --jq '{id, url}' 2>&1); then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": "gh_commit_status_failed", "detail": sys.argv[1][:500], "operation": "check_run_publish"}))' "$raw"
    return 1
  fi
  printf '%s' "$raw" | python3 -c '
import json, sys
r = json.load(sys.stdin)
print(json.dumps({"ok": True, "operation": "check_run_publish", "kind": "commit_status", "check_run_id": r.get("id"), "html_url": r.get("url")}))
'
}

tera_git_pr_list() {
  local filter_csv="${1:-}"

  _gh_require_env "pr_list" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local extra_args=()
  # Parse simple key=value pairs from the filter_csv.
  IFS=',' read -ra pairs <<< "$filter_csv"
  for pair in "${pairs[@]}"; do
    local k="${pair%%=*}"
    local v="${pair#*=}"
    case "$k" in
      state) extra_args+=(--state "$v") ;;
      base)  extra_args+=(--base "$v") ;;
      head)  extra_args+=(--head "$v") ;;
      label) extra_args+=(--label "$v") ;;
    esac
  done

  local raw
  if ! raw=$(gh pr list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      "${extra_args[@]+"${extra_args[@]}"}" \
      --json "number,title,url,state,headRefName,baseRefName" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_list_failed","detail":"%s","operation":"pr_list"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_list","prs":%s}\n' "$raw"
}

# tera_git_workflow_run <workflow_id>
# Triggers a GitHub Actions workflow dispatch.
tera_git_workflow_run() {
  local workflow_id="$1"

  _gh_require_env "workflow_run" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "git.workflow_run" "workflow=$workflow_id" >&2

  local out
  if ! out=$(gh workflow run "$workflow_id" \
      "${repo_args[@]+"${repo_args[@]}"}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$out")
    printf '{"ok":false,"reason":"gh_workflow_run_failed","detail":"%s","operation":"workflow_run"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"workflow_run","workflow_id":"%s"}\n' "$workflow_id"
}

# _gh_protection_reason <gh output> <default reason>
# Why GitHub refused a branch-rules call: plan_unsupported for a private
# repository on the free plan, which can have no branch rules at all (its
# 403 says "Upgrade to GitHub Pro"; ADR-097), not_permitted for a token
# without the right, else the default.
_gh_protection_reason() {
  if printf '%s' "$1" | grep -q 'Upgrade to GitHub Pro'; then
    printf 'plan_unsupported'
  elif printf '%s' "$1" | grep -qiE 'not accessible by integration|must have admin|HTTP 403'; then
    printf 'not_permitted'
  else
    printf '%s' "$2"
  fi
}

# tera_git_branch_protection_get <branch>
# Returns branch protection rules as JSON.
tera_git_branch_protection_get() {
  local branch="$1"

  _gh_require_env "branch_protection_get" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw
  if ! raw=$(gh api \
      "${repo_args[@]+"${repo_args[@]}"}" \
      "repos/{owner}/{repo}/branches/${branch}/protection" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"%s","detail":"%s","operation":"branch_protection_get"}\n' "$(_gh_protection_reason "$raw" gh_api_failed)" "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"branch_protection_get","branch":"%s","protection":%s}\n' "$branch" "$raw"
}

# tera_git_branch_require_check <branch> <check>
# Makes <check> a status check <branch> requires before a merge:
# an unprotected branch gets protection with that one rule; a protected one
# that already requires checks has <check> added to them. A protected
# branch that requires no checks is left as it is (turning them on would
# replace its other rules), answered status_checks_off. A token without
# the right to change the rules is answered not_permitted.
tera_git_branch_require_check() {
  local branch="$1" check="$2"

  _gh_require_env "branch_require_check" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw rc=0
  raw=$(gh api "${repo_args[@]+"${repo_args[@]}"}" "repos/{owner}/{repo}/branches/${branch}/protection" 2>&1) || rc=$?
  local out
  if [ "$rc" -ne 0 ] && printf '%s' "$raw" | grep -qi 'not protected'; then
    rc=0
    out=$(printf '{"required_status_checks":{"strict":false,"contexts":["%s"]},"enforce_admins":null,"required_pull_request_reviews":null,"restrictions":null}' "$check" \
      | gh api -X PUT "${repo_args[@]+"${repo_args[@]}"}" "repos/{owner}/{repo}/branches/${branch}/protection" --input - 2>&1) || rc=$?
  elif [ "$rc" -ne 0 ]; then
    :
  elif printf '%s' "$raw" | grep -q '"required_status_checks":{'; then
    rc=0
    out=$(printf '["%s"]' "$check" | gh api -X POST "${repo_args[@]+"${repo_args[@]}"}" "repos/{owner}/{repo}/branches/${branch}/protection/required_status_checks/contexts" --input - 2>&1) || rc=$?
    raw="$out"
  else
    printf '{"ok":false,"reason":"status_checks_off","detail":"%s is protected but requires no status checks; turn on \\"Require status checks to pass\\" in its rules and add %s there","operation":"branch_require_check"}\n' "$branch" "$check"
    return 1
  fi

  if [ "$rc" -ne 0 ]; then
    local text="${out:-$raw}" reason
    reason=$(_gh_protection_reason "$text" gh_api_failed)
    local escaped; escaped=$(tera_json_escape "$text")
    printf '{"ok":false,"reason":"%s","detail":"%s","operation":"branch_require_check"}\n' "$reason" "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"branch_require_check","branch":"%s","check":"%s"}\n' "$branch" "$check"
}

# tera_git_rebase --onto <base>
# Rebases the current branch onto <base>.
tera_git_rebase() {
  if [ "$1" != "--onto" ]; then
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

# tera_git_branch_list_with_pattern <prefix> [prefix2 ...]
# Lists remote branches whose names start with any of the given prefixes.
# Uses git ls-remote — no gh credentials required.
# Returns {"ok":true,"branches":["feat/ABC-1-slug",...]}
tera_git_branch_list_with_pattern() {
  local -a patterns=("$@")

  tera_log "git.branch_list_with_pattern" "patterns=${patterns[*]}" >&2

  local raw
  raw=$(git ls-remote --heads origin 2>/dev/null | awk '{print $2}' | sed 's|refs/heads/||' || true)

  local -a matched=()
  while IFS= read -r branch; do
    [ -z "$branch" ] && continue
    for prefix in "${patterns[@]}"; do
      case "$branch" in
        "$prefix"/*)
          matched+=("\"$branch\"")
          break
          ;;
      esac
    done
  done <<< "$raw"

  local branches_json="[]"
  if [ "${#matched[@]}" -gt 0 ]; then
    branches_json="[$(IFS=,; printf '%s' "${matched[*]}")]"
  fi

  printf '{"ok":true,"operation":"branch_list_with_pattern","branches":%s}\n' "$branches_json"
}

# tera_git_pr_list_for_branch <branch>
# Lists all PRs (open, closed, merged) whose head branch matches <branch>.
# Returns {"ok":true,"branch":"...","prs":[...]}
tera_git_pr_list_for_branch() {
  local branch="$1"

  _gh_require_env "pr_list_for_branch" || return 1

  tera_log "git.pr_list_for_branch" "branch=$branch" >&2

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  local raw
  if ! raw=$(gh pr list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --head "$branch" \
      --state all \
      --json "number,state,title,url" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_pr_list_failed","detail":"%s","operation":"pr_list_for_branch"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"pr_list_for_branch","branch":"%s","prs":%s}\n' "$branch" "$raw"
}

# _gh_b64url — base64url without padding, from stdin (JWT segments).
_gh_b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# Each GitHub App call: one round trip; a slow API must not hang the line.
_GH_APP_TIMEOUT_S=20

# tera_git_app_token
# Mints a short-lived installation token for the GitHub App the server acts
# as: a JWT signed with the App's private key (RS256, ten minutes)
# exchanged for an installation token (one hour). Reads GITHUB_APP_ID,
# GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY (PEM, "\n" escapes
# allowed) or GITHUB_APP_PRIVATE_KEY_PATH; GITHUB_API_URL for GitHub
# Enterprise. Returns {"ok":true,"operation":"app_token","token","expires_at",
# "app","account","repository_selection","permissions"}. The token is a
# secret: the caller registers it for redaction and never logs it.
tera_git_app_token() {
  local app_id="${GITHUB_APP_ID:-}" installation="${GITHUB_APP_INSTALLATION_ID:-}"
  if [ -z "$app_id" ] || [ -z "$installation" ] || { [ -z "${GITHUB_APP_PRIVATE_KEY:-}" ] && [ -z "${GITHUB_APP_PRIVATE_KEY_PATH:-}" ]; }; then
    printf '{"ok":false,"reason":"not_configured","detail":"GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY (or _PATH) are needed","operation":"app_token"}\n'
    return 1
  fi
  local api="${GITHUB_API_URL:-https://api.github.com}"
  local keyfile; keyfile=$(mktemp)
  # shellcheck disable=SC2064 # expand now: the trap must remove this call's file, not a later one's.
  trap "rm -f '$keyfile'" RETURN
  chmod 600 "$keyfile"
  if [ -n "${GITHUB_APP_PRIVATE_KEY:-}" ]; then printf '%b\n' "$GITHUB_APP_PRIVATE_KEY" > "$keyfile"; else cat "$GITHUB_APP_PRIVATE_KEY_PATH" > "$keyfile"; fi
  local now header payload signature jwt
  now=$(date +%s)
  # Issued a minute early for clock drift; GitHub accepts at most ten minutes.
  header=$(printf '{"alg":"RS256","typ":"JWT"}' | _gh_b64url)
  payload=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 540))" "$app_id" | _gh_b64url)
  if ! signature=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign "$keyfile" -binary 2>/dev/null | _gh_b64url) || [ -z "$signature" ]; then
    printf '{"ok":false,"reason":"app_key_invalid","detail":"the GitHub App private key could not sign; paste the .pem GitHub generated for the App","operation":"app_token"}\n'
    return 1
  fi
  jwt="$header.$payload.$signature"
  local app_raw token_raw app_status token_status
  app_raw=$(curl -sS --max-time "$_GH_APP_TIMEOUT_S" -H "Authorization: Bearer $jwt" -H "Accept: application/vnd.github+json" -w '\n%{http_code}' "$api/app/installations/$installation" 2>&1) || true
  app_status="${app_raw##*$'\n'}"
  token_raw=$(curl -sS --max-time "$_GH_APP_TIMEOUT_S" -X POST -H "Authorization: Bearer $jwt" -H "Accept: application/vnd.github+json" -w '\n%{http_code}' "$api/app/installations/$installation/access_tokens" 2>&1) || true
  token_status="${token_raw##*$'\n'}"
  if [ "$token_status" != "201" ]; then
    local reason="app_token_failed"
    case "$token_status" in 401) reason="app_revoked" ;; 404) reason="app_not_installed" ;; esac
    local detail; detail=$(tera_json_escape "${token_raw%$'\n'*}")
    printf '{"ok":false,"reason":"%s","status":"%s","detail":"%s","operation":"app_token"}\n' "$reason" "$token_status" "$detail"
    return 1
  fi
  [ "$app_status" = "200" ] || app_raw='{}'$'\n200'
  # Node is always here (terafactory runs on it): it reads the two answers and prints the contract's shape.
  APP_JSON="${app_raw%$'\n'*}" TOKEN_JSON="${token_raw%$'\n'*}" node -e '
    const app = JSON.parse(process.env.APP_JSON || "{}");
    const t = JSON.parse(process.env.TOKEN_JSON);
    process.stdout.write(JSON.stringify({ ok: true, operation: "app_token", token: t.token, expires_at: t.expires_at, app: app.app_slug || null, account: (app.account && app.account.login) || null, repository_selection: t.repository_selection || null, permissions: t.permissions || {} }) + "\n");
  '
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
