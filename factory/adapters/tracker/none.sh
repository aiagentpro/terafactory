#!/usr/bin/env bash
# tracker=none — file-backed tracker for tracker-less projects and the
# public demo. Writes "comments" and "sprint metadata" as YAML under
# .terafactory/artifacts/.
#
# See adapters/tracker/CONTRACT.md for the contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_tracker_artifacts() {
  printf '%s\n' "$(tera_artifacts_dir)/tracker"
}

# Who the factory's own comments are by on an account-free project.
readonly _NONE_FACTORY_AUTHOR="terafactory"

_not_configured() {
  printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"
}

_sprints_dir() {
  printf '%s\n' "$(_tracker_artifacts)/sprints"
}

# tera_tracker_list_sprints <project_key> <state>
# Sprints are stored as JSON under .terafactory/artifacts/tracker/sprints/<id>.json.
# Returns empty list when no sprint files exist (never synthesises fake data).
tera_tracker_list_sprints() {
  local project_key="$1"
  local state="$2"
  local sprints_dir
  sprints_dir=$(_sprints_dir)
  mkdir -p "$sprints_dir"

  local result
  result=$(python3 -c "
import sys, os, json, glob
sprints_dir = sys.argv[1]
state_filter = sys.argv[2]
sprints = []
for f in sorted(glob.glob(os.path.join(sprints_dir, '*.json'))):
    try:
        with open(f) as fh:
            d = json.load(fh)
        if state_filter == 'all' or d.get('state', '') == state_filter:
            sprints.append(d)
    except Exception:
        pass
print(json.dumps(sprints))
" "$sprints_dir" "$state" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"list_sprints","project":"%s","sprints":%s}\n' \
    "$project_key" "$result"
}

# tera_tracker_get_sprint_issues <sprint_id>
# Issues are stored by tera_tracker_update_issue / tera_tracker_create_issue.
# Reads all issue YAML files; returns those whose sprint field matches sprint_id.
tera_tracker_get_sprint_issues() {
  local sprint_id="$1"
  local issues_dir
  issues_dir="$(_tracker_artifacts)/issues"
  mkdir -p "$issues_dir"

  local result
  result=$(python3 -c "
import sys, os, json, glob, re
issues_dir = sys.argv[1]
sprint_id  = sys.argv[2]
pat = re.compile(r'^([\w-]+):\s*(.+)$')
issues = []
for f in sorted(glob.glob(os.path.join(issues_dir, '*.yaml'))):
    try:
        data = {}
        with open(f) as fh:
            for line in fh:
                m = pat.match(line.rstrip())
                if m:
                    data[m.group(1)] = m.group(2).strip().strip('\"')
        if data.get('sprint', '') == sprint_id:
            issues.append(data)
    except Exception:
        pass
print(json.dumps(issues))
" "$issues_dir" "$sprint_id" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"get_sprint_issues","sprint_id":"%s","issues":%s}\n' \
    "$sprint_id" "$result"
}

# tera_tracker_get_issue <issue_key>
# Reads the YAML file written by tera_tracker_update_issue / tera_tracker_create_issue.
tera_tracker_get_issue() {
  local issue_key="$1"
  local issues_dir
  issues_dir="$(_tracker_artifacts)/issues"
  local file="$issues_dir/$issue_key.yaml"

  if [ ! -f "$file" ]; then
    printf '{"ok":false,"reason":"not_found","issue_key":"%s","operation":"get_issue"}\n' "$issue_key"
    return 1
  fi

  local issue_json
  issue_json=$(python3 -c "
import sys, re, json
pat = re.compile(r'^([\w-]+):\s*(.+)$')
data = {}
with open(sys.argv[1]) as fh:
    for line in fh:
        m = pat.match(line.rstrip())
        if m:
            data[m.group(1)] = m.group(2).strip().strip('\"')
print(json.dumps(data))
" "$file" 2>/dev/null || printf '{}')

  printf '{"ok":true,"operation":"get_issue","issue":%s}\n' "$issue_json"
}

tera_tracker_update_issue() {
  local issue_key="$1"
  local field="$2"
  local value="$3"
  local dir
  dir=$(_tracker_artifacts)
  mkdir -p "$dir/issues"
  local file="$dir/issues/$issue_key.yaml"
  if [ -f "$file" ]; then
    printf '%s: "%s"\n' "$field" "$value" >> "$file"
  else
    {
      printf 'key: "%s"\n' "$issue_key"
      printf '%s: "%s"\n' "$field" "$value"
    } > "$file"
  fi
  printf '{"ok":true,"operation":"update_issue","issue_key":"%s","artifact":"%s"}\n' \
    "$issue_key" "$file"
}

# tera_tracker_add_comment <issue_key> <comment_body> [author]
# The body goes to comments/<key>/<time>-<id>.md for people to read, and the
# comment to comments/<key>.jsonl, which list_comments reads. [author] is
# who wrote it (default: the factory's own account), so a person's reply on
# an account-free project is one call.
tera_tracker_add_comment() {
  local issue_key="$1"
  local body="$2"
  local author="${3:-$_NONE_FACTORY_AUTHOR}"
  local dir
  dir=$(_tracker_artifacts)
  mkdir -p "$dir/comments/$issue_key"
  local created_at
  created_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local index="$dir/comments/$issue_key.jsonl"
  local id=1
  if [ -f "$index" ]; then id=$(( $(wc -l < "$index") + 1 )); fi
  local file="$dir/comments/$issue_key/${created_at//:/-}-$id.md"
  printf '%s\n' "$body" | tera_atomic_write "$file"
  python3 -c '
import json, sys
print(json.dumps({"id": sys.argv[1], "author": sys.argv[2], "created_at": sys.argv[3], "body": sys.argv[4]}))
' "$id" "$author" "$created_at" "$body" >> "$index"
  printf '{"ok":true,"operation":"add_comment","issue_key":"%s","artifact":"%s","comment_id":"%s","created_at":"%s","author":"%s"}\n' \
    "$issue_key" "$file" "$id" "$created_at" "$(tera_json_escape "$author")"
}

# tera_tracker_list_comments <issue_key>
# The comments add_comment wrote, oldest first (contracts/tracker-comments.schema.yaml).
tera_tracker_list_comments() {
  local issue_key="$1"
  local index
  index="$(_tracker_artifacts)/comments/$issue_key.jsonl"
  python3 -c '
import json, os, sys
path, key = sys.argv[1], sys.argv[2]
comments = []
if os.path.exists(path):
    with open(path) as fh:
        for line in fh:
            if line.strip():
                c = json.loads(line)
                comments.append({"id": str(c["id"]), "author": c.get("author") or None, "author_name": None, "created_at": c["created_at"], "body": c.get("body", "")})
print(json.dumps({"ok": True, "schema_version": 1, "operation": "list_comments", "issue_key": key, "comments": comments}))
' "$index" "$issue_key"
}

tera_tracker_attach_artifact() {
  local issue_key="$1"
  local local_path="$2"
  local kind="$3"
  local dir
  dir=$(_tracker_artifacts)
  mkdir -p "$dir/artifacts/$issue_key"
  local filename
  filename=$(basename "$local_path")
  local target="$dir/artifacts/$issue_key/${kind}-${filename}"
  cp "$local_path" "$target"
  printf '{"ok":true,"operation":"attach_artifact","issue_key":"%s","kind":"%s","artifact":"%s"}\n' \
    "$issue_key" "$kind" "$target"
}

tera_tracker_get_artifact() {
  local issue_key="$1"
  local kind="$2"
  local dir
  dir=$(_tracker_artifacts)
  local artifact_dir="$dir/artifacts/$issue_key"

  if [ ! -d "$artifact_dir" ]; then
    printf '{"ok":false,"reason":"artifact_not_found","issue_key":"%s","kind":"%s","operation":"get_artifact"}\n' \
      "$issue_key" "$kind"
    return 1
  fi

  local found=""
  for f in "$artifact_dir/$kind"-*; do
    if [ -f "$f" ]; then
      found="$f"
      break
    fi
  done

  if [ -z "$found" ]; then
    printf '{"ok":false,"reason":"artifact_not_found","issue_key":"%s","kind":"%s","operation":"get_artifact"}\n' \
      "$issue_key" "$kind"
    return 1
  fi

  printf '{"ok":true,"operation":"get_artifact","issue_key":"%s","kind":"%s","artifact":"%s"}\n' \
    "$issue_key" "$kind" "$found"
}

# upsert_status (FR-INTAKE-03): the account-free tracker keeps one status
# file per ticket, overwritten on every change.
tera_tracker_upsert_status() {
  local issue_key="$1"
  local body="$2"
  local dir
  dir="$(_tracker_artifacts)/status"
  mkdir -p "$dir"
  local file="$dir/${issue_key}.md"
  local created=true
  if [ -f "$file" ]; then created=false; fi
  printf '%s\n' "$body" | tera_atomic_write "$file"
  printf '{"ok":true,"operation":"upsert_status","issue_key":"%s","artifact":"%s","created":%s}\n' "$issue_key" "$file" "$created"
}

# list_assigned needs a networked tracker; the account-free intake path is
# kanban.md, read directly by the loop (design.md §4, §7.2).
tera_tracker_list_assigned() { _not_configured "list_assigned"; }
# The floor reads and moves kanban.md cards itself (/132); these are for networked trackers.
tera_tracker_list_available() { _not_configured "list_available"; }
tera_tracker_assign() { _not_configured "assign"; }
tera_tracker_unassign() { _not_configured "unassign"; }

tera_tracker_create_issue() {
  local project_key="$1"
  local issue_type="$2"
  local summary="$3"
  local description="$4"
  local dir
  dir=$(_tracker_artifacts)
  mkdir -p "$dir/issues"
  # Generate a synthetic key; tracker=none doesn't have real keys.
  local synthetic_id
  synthetic_id=$(date +%s%N 2>/dev/null || date +%s)
  local issue_key="${project_key}-LOCAL-${synthetic_id: -6}"
  local file="$dir/issues/$issue_key.yaml"
  {
    printf 'key: "%s"\n' "$issue_key"
    printf 'project: "%s"\n' "$project_key"
    printf 'type: "%s"\n' "$issue_type"
    printf 'summary: "%s"\n' "$summary"
    printf 'description: |\n'
    printf '%s\n' "$description" | sed 's/^/  /'
  } | tera_atomic_write "$file"
  printf '{"ok":true,"operation":"create_issue","issue_key":"%s","artifact":"%s"}\n' \
    "$issue_key" "$file"
}

tera_tracker_link_issues() {
  local from_key="$1"
  local to_key="$2"
  local link_type="$3"
  local dir
  dir=$(_tracker_artifacts)
  mkdir -p "$dir/links"
  local file="$dir/links/$from_key.yaml"
  printf -- '- to: "%s"\n  type: "%s"\n' "$to_key" "$link_type" >> "$file"
  printf '{"ok":true,"operation":"link_issues","from":"%s","to":"%s","type":"%s"}\n' \
    "$from_key" "$to_key" "$link_type"
}

tera_tracker_transition() {
  local issue_key="$1"
  local transition="$2"
  tera_tracker_update_issue "$issue_key" "status" "$transition" >/dev/null
  printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s"}\n' \
    "$issue_key" "$transition"
}

tera_tracker_close_sprint() {
  local sprint_id="$1"
  local sprints_dir
  sprints_dir=$(_sprints_dir)
  mkdir -p "$sprints_dir"
  local sprint_file="$sprints_dir/${sprint_id}.json"

  if [ -f "$sprint_file" ]; then
    python3 -c "
import sys, json
with open(sys.argv[1]) as fh:
    d = json.load(fh)
d['state'] = 'closed'
with open(sys.argv[1], 'w') as fh:
    json.dump(d, fh)
" "$sprint_file"
  else
    # Sprint file doesn't exist yet — create it in closed state.
    printf '{"id":"%s","name":"%s","state":"closed"}\n' "$sprint_id" "$sprint_id" \
      | tera_atomic_write "$sprint_file"
  fi

  tera_log "tracker.close_sprint" "sprint=$sprint_id" >&2
  printf '{"ok":true,"operation":"close_sprint","sprint_id":"%s"}\n' "$sprint_id"
}

# tera_tracker_search_issues <project_key> <sprint_label> <ac_ref>
# Returns issues in the given sprint whose description contains ac_ref.
# Used for duplicate-bug detection before filing.
tera_tracker_search_issues() {
  local project_key="$1"
  local sprint_label="$2"
  local ac_ref="$3"
  local issues_dir
  issues_dir="$(_tracker_artifacts)/issues"
  mkdir -p "$issues_dir"

  local results
  results=$(python3 -c "
import sys, os, json, glob, re
issues_dir, sprint_label, ac_ref = sys.argv[1], sys.argv[2], sys.argv[3]
pat = re.compile(r'^([\w-]+):\s*(.+)$')
matches = []
for f in sorted(glob.glob(os.path.join(issues_dir, '*.yaml'))):
    try:
        data = {}
        with open(f) as fh:
            for line in fh:
                m = pat.match(line.rstrip())
                if m:
                    data[m.group(1)] = m.group(2).strip().strip('\"')
        sprint_match = data.get('sprint', '') == sprint_label
        desc = data.get('description', '') + data.get('summary', '')
        ac_match = ac_ref.lower() in desc.lower()
        if sprint_match and ac_match:
            matches.append(data)
    except Exception:
        pass
print(json.dumps(matches))
" "$issues_dir" "$sprint_label" "$ac_ref" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"search_issues","project":"%s","sprint":"%s","ac_ref":"%s","issues":%s}\n' \
    "$project_key" "$sprint_label" "$ac_ref" "$results"
}

tera_tracker_create_companion_test() {
  local story_key="$1"
  # Synthesize a companion test issue keyed on the story.
  local project_key="${story_key%-*}"
  local body="Companion test for $story_key"
  local out
  out=$(tera_tracker_create_issue "$project_key" "test" "Test companion: $story_key" "$body")
  local test_key
  test_key=$(printf '%s' "$out" | grep -oE '"issue_key":"[^"]+"' | head -n 1 | sed -E 's/.*":"([^"]+)"/\1/')
  if [ -z "$test_key" ]; then
    printf '{"ok":false,"reason":"create_companion_test:key_extract_failed"}\n'
    return 1
  fi
  tera_tracker_link_issues "$test_key" "$story_key" "tested_by" >/dev/null
  printf '%s\n' "{\"ok\":true,\"operation\":\"create_companion_test\",\"story\":\"$story_key\",\"test\":\"$test_key\"}"
}

# tera_tracker_discover: only Jira looks its settings up from the login.
tera_tracker_discover() { printf '{"ok":false,"reason":"not_configured","operation":"discover"}\n'; }

# When sourced, expose the functions. When invoked directly with a function
# name, dispatch to it (lets the engine call this script as a subprocess).
if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
