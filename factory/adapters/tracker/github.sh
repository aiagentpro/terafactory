#!/usr/bin/env bash
# tracker=github — uses GitHub Issues via the `gh` CLI.
#
# Required env vars:
#   GH_TOKEN  — GitHub personal access token (or gh auth login must be done)
#   GH_REPO   — owner/repo (falls back to gh's auto-detect from git remote)
#
# project_key in terafactory maps to owner/repo format or is read from
# GH_REPO env var. Milestones map to "sprints".
#
# See adapters/tracker/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

# The label that sends an issue to the factory (ADR-100): GitHub assigns issues
# only to people, never to an App or an organization, so the factory's mark is
# a label the App can add, not an account.
_GH_FACTORY_LABEL="terafactory"
_GH_FACTORY_LABEL_COLOR="5319e7"
_GH_FACTORY_LABEL_TEXT="Sent to terafactory: the factory builds this issue"

_gh_check_env() {
  local op="$1"
  if ! command -v gh >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"gh_cli_not_found","operation":"%s"}\n' "$op"
    return 1
  fi
  return 0
}

# _gh_repo_args <project_key>
# The owner/repo to pass as --repo: GH_REPO when set, else the project key when
# it names one. A bare name (a hosted project's own) names no
# repository: nothing is printed, and gh reads the clone's own remote, as
# listing issues already does.
_gh_repo_args() {
  local project_key="$1"
  local repo="${GH_REPO:-$project_key}"
  case "$repo" in
    */*) printf '%s' "$repo" ;;
    *) printf '' ;;
  esac
}

# tera_tracker_list_sprints <project_key> <state>
# Milestones act as sprints in GitHub Issues.
tera_tracker_list_sprints() {
  local project_key="$1"
  local state="$2"
  _gh_check_env "list_sprints" || return 1

  local repo
  repo=$(_gh_repo_args "$project_key")

  tera_log "tracker.list_sprints" "repo=$repo" "state=$state" >&2

  local gh_state="open"
  case "$state" in
    closed) gh_state="closed" ;;
    all)    gh_state="all" ;;
    active|future) gh_state="open" ;;
  esac

  local raw
  if ! raw=$(GH_REPO="$repo" gh api \
      "repos/{owner}/{repo}/milestones?state=${gh_state}&per_page=50" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_milestones_failed","detail":"%s","operation":"list_sprints"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"list_sprints","project":"%s","sprints":%s}\n' "$project_key" "$raw"
}

# tera_tracker_get_sprint_issues <sprint_id>
# sprint_id is the milestone number.
tera_tracker_get_sprint_issues() {
  local sprint_id="$1"
  _gh_check_env "get_sprint_issues" || return 1

  local repo="${GH_REPO:-}"

  tera_log "tracker.get_sprint_issues" "sprint=$sprint_id" >&2

  local repo_args=()
  if [ -n "$repo" ]; then
    repo_args=(--repo "$repo")
  fi

  local raw
  if ! raw=$(gh issue list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --milestone "$sprint_id" \
      --state all \
      --json "number,title,state,labels,assignees,url" \
      --limit 200 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_issues_list_failed","detail":"%s","operation":"get_sprint_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_sprint_issues","sprint_id":"%s","issues":%s}\n' "$sprint_id" "$raw"
}

# gh issue list JSON -> the normalized issues of tracker-assigned.schema.yaml,
# shared by list_assigned and list_available.
_GH_ISSUES_PY='
import datetime

def gh_extra(it, now=None):
    # GitHub issues have no types or sprints: a bug label marks a defect, the milestone is the sprint, open while not past due.
    now = now or datetime.datetime.now(datetime.timezone.utc).isoformat()
    bug = any((l.get("name") or "").lower() in ("bug", "defect") for l in it.get("labels") or [])
    extra = {"type": {"kind": "bug" if bug else "task", "name": "Bug" if bug else "Issue"}}
    m = it.get("milestone") or {}
    if m.get("title"):
        due = m.get("dueOn") or ""
        extra["sprint"] = {"id": str(m.get("number") or m["title"]), "name": m["title"], "state": "closed" if due and due < now else "active"}
    return extra

def gh_issues(items):
    issues = []
    for it in items:
        issues.append({
            "key": str(it["number"]),
            "title": it.get("title") or str(it["number"]),
            "description": it.get("body") or None,
            "state": (it.get("state") or "open").lower(),
            "labels": [l["name"] for l in it.get("labels") or []],
            "url": it.get("url"),
            "priority": None,
            "updated_at": it.get("updatedAt"),
            "blocked_by": [],
            "reporter": (it.get("author") or {}).get("login"),
            # The factory holds an issue by its label, so everyone assigned is a person (ADR-100).
            "assignees": sorted(a["login"] for a in it.get("assignees") or [] if a.get("login")),
            **gh_extra(it),
        })
    return issues
'

# tera_tracker_list_assigned [account]
# Open issues carrying the factory's label, normalized to
# contracts/tracker-assigned.schema.yaml; [account] is not used (ADR-100).
# GitHub issues have no native blocker relation, so blocked_by is always empty.
tera_tracker_list_assigned() {
  _gh_check_env "list_assigned" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "tracker.list_assigned" "label=$_GH_FACTORY_LABEL" >&2

  local raw
  if ! raw=$(gh issue list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --label "$_GH_FACTORY_LABEL" --state open --limit 100 \
      --json "number,title,body,state,labels,url,updatedAt,author,assignees" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_issue_list_failed","detail":"%s","operation":"list_assigned"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$raw" | python3 -c "$_GH_ISSUES_PY
import json, sys
print(json.dumps({'ok': True, 'operation': 'list_assigned', 'assignee': sys.argv[1], 'issues': gh_issues(json.load(sys.stdin))}))
" "label:$_GH_FACTORY_LABEL"
}

# tera_tracker_list_available <project_key> <states_csv> [exclude_account]
# Open issues not already the factory's — what the floor's Backlog offers for
# intake. An issue a person is assigned to is still offered
# (ADR-095, ADR-097); one with the factory's label is the factory's and is
# left out (ADR-100). GitHub issues have no workflow states, so <states_csv>
# is not used, nor is [exclude_account]; the repository comes from GH_REPO or
# the current directory.
tera_tracker_list_available() {
  _gh_check_env "list_available" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "tracker.list_available" >&2

  local raw
  if ! raw=$(gh issue list \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --state open --limit 100 \
      --json "number,title,body,state,labels,url,updatedAt,author,assignees,milestone" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_issue_list_failed","detail":"%s","operation":"list_available"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$raw" | python3 -c "$_GH_ISSUES_PY
import json, sys
label = sys.argv[1]
items = [it for it in json.load(sys.stdin) if label not in [l.get('name') for l in it.get('labels') or []]]
print(json.dumps({'ok': True, 'operation': 'list_available', 'states': ['open'], 'issues': gh_issues(items)}))
" "$_GH_FACTORY_LABEL"
}

# tera_tracker_assign <issue_key> [account]
# Adds the factory's label to the issue: how work enters the factory (ADR-045, ADR-100). A repository without the label gets it first. [account]
# is not used.
tera_tracker_assign() {
  local issue_key="$1"
  _gh_check_env "assign" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "tracker.assign" "issue=$issue_key" >&2

  local raw
  if ! raw=$(gh issue edit "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" --add-label "$_GH_FACTORY_LABEL" 2>&1); then
    # gh answers "'<label>' not found" when the repository has no such label yet.
    case "$raw" in
      *"'$_GH_FACTORY_LABEL' not found"*)
        local created
        if ! created=$(gh label create "$_GH_FACTORY_LABEL" "${repo_args[@]+"${repo_args[@]}"}" --color "$_GH_FACTORY_LABEL_COLOR" --description "$_GH_FACTORY_LABEL_TEXT" --force 2>&1) \
          || ! raw=$(gh issue edit "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" --add-label "$_GH_FACTORY_LABEL" 2>&1); then
          local escaped; escaped=$(tera_json_escape "${created:-} ${raw}")
          printf '{"ok":false,"reason":"gh_label_failed","detail":"%s","operation":"assign"}\n' "$escaped"
          return 1
        fi ;;
      *)
        local escaped; escaped=$(tera_json_escape "$raw")
        printf '{"ok":false,"reason":"gh_issue_edit_failed","detail":"%s","operation":"assign"}\n' "$escaped"
        return 1 ;;
    esac
  fi
  printf '{"ok":true,"operation":"assign","issue_key":"%s","assignee":"label:%s"}\n' "$issue_key" "$_GH_FACTORY_LABEL"
}

# tera_tracker_unassign <issue_key> [account]
# Removes the factory's label from the issue (ADR-100).
tera_tracker_unassign() {
  local issue_key="$1"
  _gh_check_env "unassign" || return 1

  local repo_args=()
  if [ -n "${GH_REPO:-}" ]; then
    repo_args=(--repo "$GH_REPO")
  fi

  tera_log "tracker.unassign" "issue=$issue_key" >&2

  local raw
  if ! raw=$(gh issue edit "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" --remove-label "$_GH_FACTORY_LABEL" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_issue_edit_failed","detail":"%s","operation":"unassign"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"unassign","issue_key":"%s"}\n' "$issue_key"
}

# tera_tracker_upsert_status <issue_key> <body>
# Writes terafactory's one status comment on the issue (FR-INTAKE-03):
# edits the comment whose body starts with the body's first line (the
# status marker), or creates it. Never a second status comment.
tera_tracker_upsert_status() {
  local issue_key="$1"
  local body="$2"
  _gh_check_env "upsert_status" || return 1

  # gh api substitutes {owner}/{repo} from the current repository when GH_REPO is unset.
  local placeholder='{owner}/{repo}'
  local repo="${GH_REPO:-$placeholder}"
  tera_log "tracker.upsert_status" "issue=$issue_key" >&2

  local comments
  if ! comments=$(gh api --paginate "repos/${repo}/issues/${issue_key}/comments" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$comments")
    printf '{"ok":false,"reason":"gh_comments_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
    return 1
  fi
  local comment_id
  comment_id=$(printf '%s' "$comments" | python3 -c "
import json, sys
marker = sys.argv[1].split('\n', 1)[0]
print(next((str(c['id']) for c in json.load(sys.stdin) if (c.get('body') or '').startswith(marker)), ''))
" "$body")

  local raw created
  if [ -n "$comment_id" ]; then
    created=false
    raw=$(gh api -X PATCH "repos/${repo}/issues/comments/${comment_id}" -f "body=${body}" 2>&1) || {
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"gh_comment_update_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
      return 1
    }
  else
    created=true
    raw=$(gh api -X POST "repos/${repo}/issues/${issue_key}/comments" -f "body=${body}" 2>&1) || {
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"gh_comment_create_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
      return 1
    }
    comment_id=$(printf '%s' "$raw" | python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || printf '')
  fi
  printf '{"ok":true,"operation":"upsert_status","issue_key":"%s","comment_id":"%s","created":%s}\n' "$issue_key" "$comment_id" "$created"
}

# issue_key is the issue number.
tera_tracker_get_issue() {
  local issue_key="$1"
  _gh_check_env "get_issue" || return 1

  local repo="${GH_REPO:-}"
  local repo_args=()
  if [ -n "$repo" ]; then
    repo_args=(--repo "$repo")
  fi

  tera_log "tracker.get_issue" "issue=$issue_key" >&2

  local raw
  if ! raw=$(gh issue view "$issue_key" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --json "number,title,body,state,labels,assignees,milestone,url,comments" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_issue_view_failed","detail":"%s","operation":"get_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_issue","issue":%s}\n' "$raw"
}

# tera_tracker_update_issue <issue_key> <field> <value>
tera_tracker_update_issue() {
  local issue_key="$1"
  local field="$2"
  local value="$3"
  _gh_check_env "update_issue" || return 1

  local repo="${GH_REPO:-}"
  local repo_args=()
  if [ -n "$repo" ]; then
    repo_args=(--repo "$repo")
  fi

  tera_log "tracker.update_issue" "issue=$issue_key" "field=$field" >&2

  local extra_args=()
  case "$field" in
    title)    extra_args+=(--title "$value") ;;
    body)     extra_args+=(--body "$value") ;;
    state)
      local state_out
      case "$value" in
        open|reopen)
          if ! state_out=$(gh issue reopen "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" 2>&1); then
            local escaped; escaped=$(tera_json_escape "$state_out")
            printf '{"ok":false,"reason":"gh_reopen_failed","detail":"%s","operation":"update_issue"}\n' "$escaped"
            return 1
          fi
          printf '{"ok":true,"operation":"update_issue","issue_key":"%s","field":"%s"}\n' "$issue_key" "$field"
          return 0
          ;;
        closed|close)
          if ! state_out=$(gh issue close "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" 2>&1); then
            local escaped; escaped=$(tera_json_escape "$state_out")
            printf '{"ok":false,"reason":"gh_close_failed","detail":"%s","operation":"update_issue"}\n' "$escaped"
            return 1
          fi
          printf '{"ok":true,"operation":"update_issue","issue_key":"%s","field":"%s"}\n' "$issue_key" "$field"
          return 0
          ;;
        *)
          printf '{"ok":false,"reason":"invalid_state_value","value":"%s","operation":"update_issue"}\n' "$value"
          return 1
          ;;
      esac
      ;;
    milestone) extra_args+=(--milestone "$value") ;;
    label)     extra_args+=(--add-label "$value") ;;
    assignee)  extra_args+=(--add-assignee "$value") ;;
    *)
      printf '{"ok":false,"reason":"unsupported_field","field":"%s","operation":"update_issue"}\n' "$field"
      return 1
      ;;
  esac

  local out
  if ! out=$(gh issue edit "$issue_key" \
      "${repo_args[@]+"${repo_args[@]}"}" \
      "${extra_args[@]}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$out")
    printf '{"ok":false,"reason":"gh_issue_edit_failed","detail":"%s","operation":"update_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"update_issue","issue_key":"%s","field":"%s"}\n' "$issue_key" "$field"
}

# tera_tracker_add_comment <issue_key> <comment_body>
tera_tracker_add_comment() {
  local issue_key="$1"
  local body_text="$2"
  _gh_check_env "add_comment" || return 1

  # gh api substitutes {owner}/{repo} from the current repository when GH_REPO is unset.
  local placeholder='{owner}/{repo}'
  local repo="${GH_REPO:-$placeholder}"

  tera_log "tracker.add_comment" "issue=$issue_key" >&2

  # The REST call answers the comment's id, time and author, so a reply after it can be told from what came before.
  local raw
  if ! raw=$(gh api -X POST "repos/${repo}/issues/${issue_key}/comments" -f "body=${body_text}" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_comment_failed","detail":"%s","operation":"add_comment"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$raw" | python3 -c '
import json, sys
try:
    c = json.load(sys.stdin)
except ValueError:
    c = {}
out = {"ok": True, "operation": "add_comment", "issue_key": sys.argv[1], "comment_id": str(c.get("id", "")), "url": c.get("html_url", "")}
if c.get("created_at"):
    out["created_at"] = c["created_at"]
if (c.get("user") or {}).get("login"):
    out["author"] = c["user"]["login"]
print(json.dumps(out))
' "$issue_key"
}

# tera_tracker_list_comments <issue_key>
# The issue's comments, oldest first, markdown bodies as written
# (contracts/tracker-comments.schema.yaml); every page is read.
tera_tracker_list_comments() {
  local issue_key="$1"
  _gh_check_env "list_comments" || return 1

  local placeholder='{owner}/{repo}'
  local repo="${GH_REPO:-$placeholder}"
  tera_log "tracker.list_comments" "issue=$issue_key" >&2

  local raw
  if ! raw=$(gh api --paginate "repos/${repo}/issues/${issue_key}/comments?per_page=100" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"gh_comments_failed","detail":"%s","operation":"list_comments"}\n' "$escaped"
    return 1
  fi

  # --paginate prints one JSON array per page, back to back.
  printf '%s' "$raw" | python3 -c '
import json, sys
text, pos, rows = sys.stdin.read(), 0, []
decoder = json.JSONDecoder()
while pos < len(text):
    if text[pos].isspace():
        pos += 1
        continue
    page, pos = decoder.raw_decode(text, pos)
    rows += page
comments = [{"id": str(c["id"]), "author": (c.get("user") or {}).get("login") or None, "author_name": None, "created_at": c.get("created_at") or "", "body": c.get("body") or ""} for c in rows]
comments.sort(key=lambda c: c["created_at"])
print(json.dumps({"ok": True, "schema_version": 1, "operation": "list_comments", "issue_key": sys.argv[1], "comments": comments}))
' "$issue_key" || { printf '{"ok":false,"reason":"gh_comments_unreadable","operation":"list_comments"}\n'; return 1; }
}

# tera_tracker_attach_artifact <issue_key> <local_path> <kind>
# GitHub Issues does not support binary attachments; store locally + link via comment.
tera_tracker_attach_artifact() {
  local issue_key="$1"
  local local_path="$2"
  local kind="$3"
  _gh_check_env "attach_artifact" || return 1

  if [ ! -f "$local_path" ]; then
    printf '{"ok":false,"reason":"file_not_found","path":"%s","operation":"attach_artifact"}\n' "$local_path"
    return 1
  fi

  tera_log "tracker.attach_artifact" "issue=$issue_key" "kind=$kind" >&2

  local artifacts_dir
  artifacts_dir=$(tera_artifacts_dir)/tracker/artifacts/"$issue_key"
  mkdir -p "$artifacts_dir"
  local filename
  filename=$(basename "$local_path")
  local target="$artifacts_dir/${kind}-${filename}"
  cp "$local_path" "$target"

  local comment_body="Artifact attached (kind: ${kind}): \`${target}\`"
  tera_tracker_add_comment "$issue_key" "$comment_body" >/dev/null

  printf '{"ok":true,"operation":"attach_artifact","issue_key":"%s","kind":"%s","artifact":"%s"}\n' \
    "$issue_key" "$kind" "$target"
}

# tera_tracker_create_issue <project_key> <type> <summary> <description>
tera_tracker_create_issue() {
  local project_key="$1"
  local issue_type="$2"
  local summary="$3"
  local description="$4"
  _gh_check_env "create_issue" || return 1

  local repo
  repo=$(_gh_repo_args "$project_key")

  tera_log "tracker.create_issue" "repo=$repo" "type=$issue_type" >&2

  # gh issue create prints the new issue's URL (it has no --json); the number is its last path part.
  local repo_args=()
  [ -n "$repo" ] && repo_args=(--repo "$repo")
  local raw
  if ! raw=$(gh issue create \
      "${repo_args[@]+"${repo_args[@]}"}" \
      --title "$summary" \
      --body "$description" \
      --label "$issue_type" 2>&1); then
    # Label may not exist; retry without it.
    if ! raw=$(gh issue create \
        "${repo_args[@]+"${repo_args[@]}"}" \
        --title "$summary" \
        --body "$description" 2>&1); then
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"gh_create_failed","detail":"%s","operation":"create_issue"}\n' "$escaped"
      return 1
    fi
  fi

  local issue_number
  issue_number=$(printf '%s' "$raw" | grep -Eo 'https://[^[:space:]]+/issues/[0-9]+' | tail -n 1 | sed -E 's#.*/issues/##')
  if [ -z "$issue_number" ]; then
    printf '{"ok":false,"reason":"gh_create_unreadable","detail":"gh printed no issue URL","operation":"create_issue"}\n'
    return 1
  fi

  printf '{"ok":true,"operation":"create_issue","issue_key":"%s"}\n' "$issue_number"
}

# tera_tracker_link_issues <from_key> <to_key> <link_type>
# GitHub has no native issue links; add a cross-reference comment.
tera_tracker_link_issues() {
  local from_key="$1"
  local to_key="$2"
  local link_type="$3"
  _gh_check_env "link_issues" || return 1

  tera_log "tracker.link_issues" "from=$from_key" "to=$to_key" "type=$link_type" >&2

  local comment_body="Linked to #${to_key} (${link_type})"
  tera_tracker_add_comment "$from_key" "$comment_body" >/dev/null

  printf '{"ok":true,"operation":"link_issues","from":"%s","to":"%s","type":"%s"}\n' \
    "$from_key" "$to_key" "$link_type"
}

# tera_tracker_transition <issue_key> <transition_name>
# Maps open/close transitions to gh issue open/close; any other state name is a no-op, since issues have no workflow states.
tera_tracker_transition() {
  local issue_key="$1"
  local transition_name="$2"
  _gh_check_env "transition" || return 1

  local repo="${GH_REPO:-}"
  local repo_args=()
  if [ -n "$repo" ]; then
    repo_args=(--repo "$repo")
  fi

  tera_log "tracker.transition" "issue=$issue_key" "to=$transition_name" >&2

  local out
  case "$transition_name" in
    open|reopen|"In Progress"|"To Do")
      if ! out=$(gh issue reopen "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$out")
        printf '{"ok":false,"reason":"gh_reopen_failed","detail":"%s","operation":"transition"}\n' "$escaped"
        return 1
      fi
      ;;
    closed|close|done|"Done")
      if ! out=$(gh issue close "$issue_key" "${repo_args[@]+"${repo_args[@]}"}" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$out")
        printf '{"ok":false,"reason":"gh_close_failed","detail":"%s","operation":"transition"}\n' "$escaped"
        return 1
      fi
      ;;
    *)
      # GitHub issues have no workflow states beyond open and closed, so another state name
      # (Ready, Backlog) is the loop's own word, not something to mirror: a label that does
      # not exist would refuse the move, and one made here would litter the repository.
      ;;
  esac

  printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s"}\n' "$issue_key" "$transition_name"
}

# tera_tracker_close_sprint <sprint_id>
# Closes the milestone (sprint_id = milestone number).
tera_tracker_close_sprint() {
  local sprint_id="$1"
  _gh_check_env "close_sprint" || return 1

  local repo="${GH_REPO:-}"

  tera_log "tracker.close_sprint" "sprint=$sprint_id" >&2

  local api_args=()
  if [ -n "$repo" ]; then
    api_args=(--repo "$repo")
  fi

  local out
  if ! out=$(gh api \
      "${api_args[@]+"${api_args[@]}"}" \
      --method PATCH \
      "repos/{owner}/{repo}/milestones/${sprint_id}" \
      --field "state=closed" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$out")
    printf '{"ok":false,"reason":"gh_close_sprint_failed","detail":"%s","operation":"close_sprint"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"close_sprint","sprint_id":"%s"}\n' "$sprint_id"
}

# tera_tracker_create_companion_test <story_key>
tera_tracker_create_companion_test() {
  local story_key="$1"
  _gh_check_env "create_companion_test" || return 1

  local project_key="${GH_REPO:-$story_key}"
  local body_text="Companion test for #$story_key"

  local out
  if ! out=$(tera_tracker_create_issue "$project_key" "test" "Test companion: #$story_key" "$body_text"); then
    printf '{"ok":false,"reason":"create_companion_test_failed","story":"%s","operation":"create_companion_test"}\n' "$story_key"
    return 1
  fi

  local test_key
  test_key=$(printf '%s' "$out" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('issue_key',''))" 2>/dev/null || printf '')

  if [ -z "$test_key" ]; then
    printf '{"ok":false,"reason":"key_extract_failed","operation":"create_companion_test"}\n'
    return 1
  fi

  tera_tracker_link_issues "$test_key" "$story_key" "tested_by" >/dev/null

  printf '{"ok":true,"operation":"create_companion_test","story":"%s","test":"%s"}\n' "$story_key" "$test_key"
}

# tera_tracker_discover: only Jira looks its settings up from the login.
tera_tracker_discover() { printf '{"ok":false,"reason":"not_configured","operation":"discover"}\n'; }

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
