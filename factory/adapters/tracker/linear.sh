#!/usr/bin/env bash
# tracker=linear — wraps the Linear GraphQL API via curl.
#
# Required env vars:
#   LINEAR_API_KEY  — Linear personal API key (never logged)
#
# Optional env vars:
#   LINEAR_TEAM_ID  — default Linear team ID (overrides project_key lookup)
#
# See adapters/tracker/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _LINEAR_URL="https://api.linear.app/graphql"
# Linear's largest page: a ticket waiting for an answer is never this long a thread.
readonly _LINEAR_COMMENT_PAGE_SIZE=250

_linear_check_env() {
  local op="$1"
  if [ -z "${LINEAR_API_KEY:-}" ]; then
    printf '{"ok":false,"reason":"env_not_set","var":"LINEAR_API_KEY","operation":"%s"}\n' "$op"
    return 1
  fi
  return 0
}

# _linear_gql <query_json>
# Posts a GraphQL query/mutation. Emits the raw response body on stdout.
_linear_gql() {
  local payload="$1"

  local response
  if ! response=$(curl --silent --show-error --fail \
    --request POST \
    --header "Authorization: ${LINEAR_API_KEY}" \
    --header "Content-Type: application/json" \
    --header "Accept: application/json" \
    --data "$payload" \
    "$_LINEAR_URL" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"network_error","detail":"%s"}\n' "$escaped"
    return 1
  fi

  # Check for top-level errors array from GraphQL.
  local has_errors
  has_errors=$(printf '%s' "$response" | python3 -c \
    "import sys,json; d=json.load(sys.stdin); print('1' if d.get('errors') else '0')" 2>/dev/null || printf '0')

  if [ "$has_errors" = "1" ]; then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"graphql_error","detail":"%s"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$response"
}

# _linear_issue_uuid <identifier>
# Resolves a human-readable identifier (e.g. ENG-123) to the Linear UUID.
# Returns empty string on failure (caller must check).
_linear_issue_uuid() {
  local identifier="$1"
  local payload
  payload=$(python3 -c "
import json, sys
ident = sys.argv[1]
q = f'query {{ issue(id: \"{ident}\") {{ id }} }}'
print(json.dumps({'query': q}))
" "$identifier")

  local response
  if ! response=$(_linear_gql "$payload" 2>/dev/null); then
    printf ''
    return 1
  fi

  printf '%s' "$response" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('data',{}).get('issue',{}).get('id',''))" \
    2>/dev/null || printf ''
}

# _linear_team_id <project_key>
# Looks up the Linear team ID by key. Falls back to LINEAR_TEAM_ID env.
_linear_team_id() {
  local project_key="$1"

  if [ -n "${LINEAR_TEAM_ID:-}" ]; then
    printf '%s' "$LINEAR_TEAM_ID"
    return 0
  fi

  local payload
  payload=$(python3 -c "
import json, sys
key = sys.argv[1]
q = 'query { teams { nodes { id key } } }'
print(json.dumps({'query': q}))
" "$project_key")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    printf ''
    return 1
  fi

  local team_id
  team_id=$(printf '%s' "$response" | python3 -c "
import sys, json
key = sys.argv[1]
data = json.load(sys.stdin)
teams = data.get('data', {}).get('teams', {}).get('nodes', [])
for t in teams:
    if t.get('key', '').lower() == key.lower():
        print(t['id'])
        sys.exit(0)
# Fallback: return first team id
if teams:
    print(teams[0]['id'])
" "$project_key" 2>/dev/null || printf '')

  printf '%s' "$team_id"
}

# tera_tracker_list_sprints <project_key> <state>
tera_tracker_list_sprints() {
  local project_key="$1"
  local state="$2"
  _linear_check_env "list_sprints" || return 1

  tera_log "tracker.list_sprints" "project=$project_key" "state=$state" >&2

  local team_id
  team_id=$(_linear_team_id "$project_key") || {
    printf '{"ok":false,"reason":"team_not_found","project":"%s","operation":"list_sprints"}\n' "$project_key"
    return 1
  }

  local state_filter=""
  if [ "$state" != "all" ]; then
    state_filter="(filter: {status: {eq: \"$state\"}})"
  fi

  local payload
  payload=$(python3 -c "
import json, sys
team_id, sf = sys.argv[1], sys.argv[2]
q = f'''query {{
  team(id: \"{team_id}\") {{
    cycles{sf} {{
      nodes {{ id name number status startsAt endsAt }}
    }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$team_id" "$state_filter")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_query_failed","detail":"%s","operation":"list_sprints"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"list_sprints","project":"%s","sprints":%s}\n' \
    "$project_key" "$response"
}

# tera_tracker_get_sprint_issues <sprint_id>
tera_tracker_get_sprint_issues() {
  local sprint_id="$1"
  _linear_check_env "get_sprint_issues" || return 1

  tera_log "tracker.get_sprint_issues" "sprint=$sprint_id" >&2

  local payload
  payload=$(python3 -c "
import json, sys
cycle_id = sys.argv[1]
q = f'''query {{
  cycle(id: \"{cycle_id}\") {{
    issues {{
      nodes {{ id identifier title state {{ name }} priority assignee {{ name }} }}
    }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$sprint_id")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_query_failed","detail":"%s","operation":"get_sprint_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_sprint_issues","sprint_id":"%s","issues":%s}\n' \
    "$sprint_id" "$response"
}

# tera_tracker_get_issue <issue_key>
# tera_tracker_list_assigned <assignee>
# Open issues (state type not completed/canceled) assigned to <assignee>
# (email, name or display name), normalized to
# contracts/tracker-assigned.schema.yaml.
# GraphQL issue nodes -> the normalized issues of tracker-assigned.schema.yaml,
# shared by list_assigned and list_available.
_LINEAR_ISSUES_PY='
import datetime

def linear_extra(n, now=None):
    # Linear has no issue types: a Bug label marks a defect, a sub-issue is a subtask; its project is the container, its cycle the sprint.
    now = now or datetime.datetime.now(datetime.timezone.utc).isoformat()
    labels = [l["name"].lower() for l in (n.get("labels") or {}).get("nodes", []) if l.get("name")]
    bug = any(l in ("bug", "defect") for l in labels)
    extra = {"type": {"kind": "bug" if bug else ("subtask" if n.get("parent") else "task"), "name": "Bug" if bug else ("Sub-issue" if n.get("parent") else "Issue")}}
    project = n.get("project") or {}
    if project.get("id") and project.get("name"):
        extra["epic"] = {"key": project["id"], "title": project["name"], "url": project.get("url")}
    cycle = n.get("cycle") or {}
    if cycle.get("id"):
        starts, ends = cycle.get("startsAt") or "", cycle.get("endsAt") or ""
        state = "future" if starts and starts > now else ("closed" if ends and ends <= now else "active")
        extra["sprint"] = {"id": cycle["id"], "name": cycle.get("name") or "Cycle {}".format(cycle.get("number", "")).strip(), "state": state}
    return extra

def linear_issues(nodes):
    issues = []
    for n in nodes:
        prio = n.get("priority")
        issues.append({
            "key": n["identifier"],
            "title": n.get("title") or n["identifier"],
            "description": n.get("description") or None,
            "state": (n.get("state") or {}).get("name") or "unknown",
            "labels": [l["name"] for l in (n.get("labels") or {}).get("nodes", [])],
            "url": n.get("url"),
            # Linear: 0 = no priority, 1 = urgent ... 4 = low.
            "priority": prio if isinstance(prio, int) and prio > 0 else None,
            "updated_at": n.get("updatedAt"),
            "blocked_by": [r["issue"]["identifier"] for r in (n.get("inverseRelations") or {}).get("nodes", []) if r.get("type") == "blocks" and r.get("issue")],
            "blocker_states": {r["issue"]["identifier"]: r["issue"]["state"]["name"] for r in (n.get("inverseRelations") or {}).get("nodes", []) if r.get("type") == "blocks" and ((r.get("issue") or {}).get("state") or {}).get("name")},
            # Done by the state'"'"'s type, whatever the team calls it (Shipped, Duplicate).
            "blocker_done": [r["issue"]["identifier"] for r in (n.get("inverseRelations") or {}).get("nodes", []) if r.get("type") == "blocks" and ((r.get("issue") or {}).get("state") or {}).get("type") in ("completed", "canceled")],
            # Linear has one assignee (the terafactory account), so no one else is assigned.
            "reporter": (n.get("creator") or {}).get("email"),
            "assignees": [],
            **linear_extra(n),
        })
    return issues
'

tera_tracker_list_assigned() {
  local assignee="$1"
  local team_key="${2:-}"
  _linear_check_env "list_assigned" || return 1

  tera_log "tracker.list_assigned" "assignee=$assignee" "team=$team_key" >&2

  # One team's issues when the policy names its key: an account shared across teams takes in only this project's tickets.
  local team_filter=""
  # shellcheck disable=SC2016 # $t is a GraphQL variable, not a shell expansion.
  [ -n "$team_key" ] && team_filter=', team: { key: { eq: $t } }'
  # shellcheck disable=SC2016 # $a and $t are GraphQL variables, not shell expansions.
  local query='query($a: String!'"${team_key:+, \$t: String!}"') { issues(first: 100, filter: { assignee: { or: [{ email: { eq: $a } }, { name: { eq: $a } }, { displayName: { eq: $a } }] }, state: { type: { nin: ["completed", "canceled"] } }'"$team_filter"' }) { nodes { identifier title description url priority updatedAt state { name } creator { email } labels { nodes { name } } inverseRelations { nodes { type issue { identifier state { name type } } } } } } }'
  local payload
  payload=$(python3 -c "
import json, sys
variables = {'a': sys.argv[2]}
if sys.argv[3]:
    variables['t'] = sys.argv[3]
print(json.dumps({'query': sys.argv[1], 'variables': variables}))
" "$query" "$assignee" "$team_key")

  local response
  if ! response=$(_linear_gql "$payload"); then
    printf '%s\n' "$response"
    return 1
  fi

  printf '%s' "$response" | python3 -c "$_LINEAR_ISSUES_PY
import json, sys
assignee = sys.argv[1]
nodes = json.load(sys.stdin).get('data', {}).get('issues', {}).get('nodes', [])
print(json.dumps({'ok': True, 'operation': 'list_assigned', 'assignee': assignee, 'issues': linear_issues(nodes)}))
" "$assignee"
}

# tera_tracker_list_available <project_key> <states_csv> <exclude_assignee>
# Open issues in the given workflow states that nobody is assigned to — what
# the floor's Backlog offers for intake.
tera_tracker_list_available() {
  local states_csv="$2"
  _linear_check_env "list_available" || return 1

  tera_log "tracker.list_available" "states=$states_csv" >&2

  # shellcheck disable=SC2016 # $s is a GraphQL variable, not a shell expansion.
  local query='query($s: [String!]) { issues(first: 100, filter: { assignee: { null: true }, state: { name: { in: $s }, type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title description url priority updatedAt state { name } creator { email } labels { nodes { name } } inverseRelations { nodes { type issue { identifier state { name type } } } } parent { identifier } project { id name url } cycle { id number name startsAt endsAt } } } }'
  local payload
  payload=$(python3 -c "
import json, sys
states = [s.strip() for s in sys.argv[2].split(',') if s.strip()]
print(json.dumps({'query': sys.argv[1], 'variables': {'s': states}}))
" "$query" "$states_csv")

  local response
  if ! response=$(_linear_gql "$payload"); then
    printf '%s\n' "$response"
    return 1
  fi

  printf '%s' "$response" | python3 -c "$_LINEAR_ISSUES_PY
import json, sys
nodes = json.load(sys.stdin).get('data', {}).get('issues', {}).get('nodes', [])
print(json.dumps({'ok': True, 'operation': 'list_available', 'states': [s.strip() for s in sys.argv[1].split(',') if s.strip()], 'issues': linear_issues(nodes)}))
" "$states_csv"
}

# tera_tracker_assign <issue_key> <assignee>
# Assigns the issue to the Linear user whose email, name or display name is
# <assignee> — terafactory's account (ADR-045).
tera_tracker_assign() {
  local issue_key="$1"
  local assignee="$2"
  _linear_check_env "assign" || return 1

  tera_log "tracker.assign" "issue=$issue_key" >&2

  # shellcheck disable=SC2016 # $a is a GraphQL variable, not a shell expansion.
  local lookup='query($a: String!) { users(filter: { or: [{ email: { eq: $a } }, { name: { eq: $a } }, { displayName: { eq: $a } }] }) { nodes { id } } }'
  local response
  # The payload is built on its own line: bash 3.2 (macOS) splits nested double quotes inside $( ) and breaks the Python.
  local payload
  payload=$(python3 -c 'import json, sys; print(json.dumps({"query": sys.argv[1], "variables": {"a": sys.argv[2]}}))' "$lookup" "$assignee")
  if ! response=$(_linear_gql "$payload"); then
    printf '%s\n' "$response"
    return 1
  fi
  local user_id
  user_id=$(printf '%s' "$response" | python3 -c "import json, sys; n = json.load(sys.stdin).get('data', {}).get('users', {}).get('nodes', []); print(n[0]['id'] if n else '')")
  if [ -z "$user_id" ]; then
    printf '{"ok":false,"reason":"unknown_assignee","detail":"no Linear user named %s","operation":"assign"}\n' "$(tera_json_escape "$assignee")"
    return 1
  fi

  # shellcheck disable=SC2016 # $i and $u are GraphQL variables, not shell expansions.
  local mutation='mutation($i: String!, $u: String!) { issueUpdate(id: $i, input: { assigneeId: $u }) { success } }'
  payload=$(python3 -c 'import json, sys; print(json.dumps({"query": sys.argv[1], "variables": {"i": sys.argv[2], "u": sys.argv[3]}}))' "$mutation" "$issue_key" "$user_id")
  if ! response=$(_linear_gql "$payload"); then
    printf '%s\n' "$response"
    return 1
  fi
  printf '{"ok":true,"operation":"assign","issue_key":"%s","assignee":"%s"}\n' "$issue_key" "$(tera_json_escape "$assignee")"
}

# tera_tracker_unassign <issue_key> [assignee]
# Leaves the issue with no assignee.
tera_tracker_unassign() {
  local issue_key="$1"
  _linear_check_env "unassign" || return 1

  tera_log "tracker.unassign" "issue=$issue_key" >&2

  # shellcheck disable=SC2016 # $i is a GraphQL variable, not a shell expansion.
  local mutation='mutation($i: String!) { issueUpdate(id: $i, input: { assigneeId: null }) { success } }'
  local response
  # Built on its own line: bash 3.2 (macOS) splits nested double quotes inside $( ).
  local payload
  payload=$(python3 -c 'import json, sys; print(json.dumps({"query": sys.argv[1], "variables": {"i": sys.argv[2]}}))' "$mutation" "$issue_key")
  if ! response=$(_linear_gql "$payload"); then
    printf '%s\n' "$response"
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
  _linear_check_env "upsert_status" || return 1

  tera_log "tracker.upsert_status" "issue=$issue_key" >&2

  # shellcheck disable=SC2016 # $id is a GraphQL variable, not a shell expansion.
  local query='query($id: String!) { issue(id: $id) { id comments(first: 100) { nodes { id body } } } }'
  local lookup
  lookup=$(python3 -c "import json, sys; print(json.dumps({'query': sys.argv[1], 'variables': {'id': sys.argv[2]}}))" "$query" "$issue_key")
  local found
  if ! found=$(_linear_gql "$lookup"); then
    printf '%s\n' "$found"
    return 1
  fi

  local mutation
  mutation=$(printf '%s' "$found" | python3 -c "
import json, sys
body = sys.argv[1]
marker = body.split('\n', 1)[0]
issue = json.load(sys.stdin).get('data', {}).get('issue') or {}
existing = next((c['id'] for c in (issue.get('comments') or {}).get('nodes', []) if (c.get('body') or '').startswith(marker)), None)
if existing:
    q = 'mutation(\$id: String!, \$body: String!) { commentUpdate(id: \$id, input: { body: \$body }) { success comment { id } } }'
    print(json.dumps({'query': q, 'variables': {'id': existing, 'body': body}}))
else:
    q = 'mutation(\$issueId: String!, \$body: String!) { commentCreate(input: { issueId: \$issueId, body: \$body }) { success comment { id } } }'
    print(json.dumps({'query': q, 'variables': {'issueId': issue.get('id', ''), 'body': body}}))
" "$body")

  local response
  if ! response=$(_linear_gql "$mutation"); then
    printf '%s\n' "$response"
    return 1
  fi
  printf '%s' "$response" | python3 -c "
import json, sys
key = sys.argv[1]
data = json.load(sys.stdin).get('data', {})
created = 'commentCreate' in data
result = data.get('commentCreate') or data.get('commentUpdate') or {}
if not result.get('success'):
    print(json.dumps({'ok': False, 'reason': 'linear_comment_failed', 'operation': 'upsert_status'}))
    sys.exit(1)
print(json.dumps({'ok': True, 'operation': 'upsert_status', 'issue_key': key, 'comment_id': result['comment']['id'], 'created': created}))
" "$issue_key"
}

# issue_key is the Linear identifier e.g. ENG-123
tera_tracker_get_issue() {
  local issue_key="$1"
  _linear_check_env "get_issue" || return 1

  tera_log "tracker.get_issue" "issue=$issue_key" >&2

  local payload
  payload=$(python3 -c "
import json, sys
identifier = sys.argv[1]
q = f'''query {{
  issue(id: \"{identifier}\") {{
    id identifier title description state {{ name }} priority
    assignee {{ name email }} labels {{ nodes {{ name }} }}
    comments {{ nodes {{ id body createdAt }} }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$issue_key")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_query_failed","detail":"%s","operation":"get_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_issue","issue":%s}\n' "$response"
}

# tera_tracker_update_issue <issue_key> <field> <value>
tera_tracker_update_issue() {
  local issue_key="$1"
  local field="$2"
  local value="$3"
  _linear_check_env "update_issue" || return 1

  tera_log "tracker.update_issue" "issue=$issue_key" "field=$field" >&2

  # Resolve issue id from identifier first.
  local resolve_payload
  resolve_payload=$(python3 -c "
import json, sys
identifier = sys.argv[1]
q = f'query {{ issue(id: \"{identifier}\") {{ id }} }}'
print(json.dumps({'query': q}))
" "$issue_key")

  local resolve_response
  if ! resolve_response=$(_linear_gql "$resolve_payload" 2>&1); then
    printf '{"ok":false,"reason":"issue_resolve_failed","issue":"%s","operation":"update_issue"}\n' "$issue_key"
    return 1
  fi

  local issue_id
  issue_id=$(printf '%s' "$resolve_response" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('data',{}).get('issue',{}).get('id',''))" 2>/dev/null || printf '')

  if [ -z "$issue_id" ]; then
    printf '{"ok":false,"reason":"issue_not_found","issue":"%s","operation":"update_issue"}\n' "$issue_key"
    return 1
  fi

  local payload
  payload=$(python3 -c "
import json, sys
issue_id, field, value = sys.argv[1], sys.argv[2], sys.argv[3]
# Try numeric coercion for priority fields
try:
    v = int(value)
except ValueError:
    v = value
q = f'mutation {{ issueUpdate(id: \"{issue_id}\", input: {{{json.dumps(field)[1:-1]}: {json.dumps(v)}}}) {{ success issue {{ id identifier }} }} }}'
print(json.dumps({'query': q}))
" "$issue_id" "$field" "$value")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_update_failed","detail":"%s","operation":"update_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"update_issue","issue_key":"%s","field":"%s"}\n' "$issue_key" "$field"
}

# tera_tracker_add_comment <issue_key> <comment_body>
tera_tracker_add_comment() {
  local issue_key="$1"
  local body_text="$2"
  _linear_check_env "add_comment" || return 1

  tera_log "tracker.add_comment" "issue=$issue_key" >&2

  # commentCreate requires UUID, not human-readable identifier.
  local issue_uuid
  issue_uuid=$(_linear_issue_uuid "$issue_key") || true
  if [ -z "$issue_uuid" ]; then
    printf '{"ok":false,"reason":"issue_not_found","issue":"%s","operation":"add_comment"}\n' "$issue_key"
    return 1
  fi

  local payload
  payload=$(python3 -c "
import json, sys
issue_uuid, body = sys.argv[1], sys.argv[2]
q = f'''mutation {{
  commentCreate(input: {{issueId: \"{issue_uuid}\", body: {json.dumps(body)}}}) {{
    success comment {{ id createdAt user {{ email }} }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$issue_uuid" "$body_text")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_comment_failed","detail":"%s","operation":"add_comment"}\n' "$escaped"
    return 1
  fi

  # The comment's id, time and author, so a reply after it can be told from what came before.
  printf '%s' "$response" | python3 -c '
import json, sys
try:
    c = ((json.load(sys.stdin).get("data") or {}).get("commentCreate") or {}).get("comment") or {}
except ValueError:
    c = {}
out = {"ok": True, "operation": "add_comment", "issue_key": sys.argv[1], "comment_id": c.get("id", "")}
if c.get("createdAt"):
    out["created_at"] = c["createdAt"]
if (c.get("user") or {}).get("email"):
    out["author"] = c["user"]["email"]
print(json.dumps(out))
' "$issue_key"
}

# tera_tracker_list_comments <issue_key>
# The issue's comments, oldest first, markdown bodies as written
# (contracts/tracker-comments.schema.yaml). One page of _LINEAR_COMMENT_PAGE_SIZE;
# past that the answer says truncated.
tera_tracker_list_comments() {
  local issue_key="$1"
  _linear_check_env "list_comments" || return 1

  tera_log "tracker.list_comments" "issue=$issue_key" >&2

  # shellcheck disable=SC2016 # $id and $n are GraphQL variables, not shell expansions.
  local query='query($id: String!, $n: Int!) { issue(id: $id) { comments(first: $n) { pageInfo { hasNextPage } nodes { id body createdAt user { email name } } } } }'
  local payload
  payload=$(python3 -c "import json, sys; print(json.dumps({'query': sys.argv[1], 'variables': {'id': sys.argv[2], 'n': int(sys.argv[3])}}))" "$query" "$issue_key" "$_LINEAR_COMMENT_PAGE_SIZE")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_comments_failed","detail":"%s","operation":"list_comments"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$response" | python3 -c '
import json, sys
issue = (json.load(sys.stdin).get("data") or {}).get("issue")
if issue is None:
    print(json.dumps({"ok": False, "reason": "issue_not_found", "issue": sys.argv[1], "operation": "list_comments"}))
    sys.exit(1)
page = issue.get("comments") or {}
comments = []
for c in page.get("nodes", []):
    u = c.get("user") or {}
    comments.append({"id": c["id"], "author": u.get("email") or None, "author_name": u.get("name"), "created_at": c.get("createdAt") or "", "body": c.get("body") or ""})
comments.sort(key=lambda c: c["created_at"])
out = {"ok": True, "schema_version": 1, "operation": "list_comments", "issue_key": sys.argv[1], "comments": comments}
if (page.get("pageInfo") or {}).get("hasNextPage"):
    out["truncated"] = True
print(json.dumps(out))
' "$issue_key"
}

# tera_tracker_attach_artifact <issue_key> <local_path> <kind>
# Linear does not have a native attachment upload API accessible without OAuth.
# Store the artifact locally under .terafactory/artifacts/ and link via comment.
tera_tracker_attach_artifact() {
  local issue_key="$1"
  local local_path="$2"
  local kind="$3"
  _linear_check_env "attach_artifact" || return 1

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

  # Post a comment linking to the local artifact path.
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
  _linear_check_env "create_issue" || return 1

  tera_log "tracker.create_issue" "project=$project_key" "type=$issue_type" >&2

  local team_id
  team_id=$(_linear_team_id "$project_key") || {
    printf '{"ok":false,"reason":"team_not_found","project":"%s","operation":"create_issue"}\n' "$project_key"
    return 1
  }

  local payload
  payload=$(python3 -c "
import json, sys
team_id, title, description = sys.argv[1], sys.argv[2], sys.argv[3]
q = f'''mutation {{
  issueCreate(input: {{
    teamId: \"{team_id}\"
    title: {json.dumps(title)}
    description: {json.dumps(description)}
  }}) {{
    success issue {{ id identifier }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$team_id" "$summary" "$description")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_create_failed","detail":"%s","operation":"create_issue"}\n' "$escaped"
    return 1
  fi

  local issue_key
  issue_key=$(printf '%s' "$response" | python3 -c \
    "import sys,json; print(((json.load(sys.stdin).get('data') or {}).get('issueCreate') or {}).get('issue',{}).get('identifier',''))" \
    2>/dev/null || printf '')
  # A GraphQL error answers 200 with no issue: that is a failed create, never an ok with no key.
  if [ -z "$issue_key" ]; then
    printf '{"ok":false,"reason":"linear_create_failed","detail":"Linear created no issue","operation":"create_issue"}\n'
    return 1
  fi

  printf '{"ok":true,"operation":"create_issue","issue_key":"%s"}\n' "$issue_key"
}

# tera_tracker_link_issues <from_key> <to_key> <link_type>
tera_tracker_link_issues() {
  local from_key="$1"
  local to_key="$2"
  local link_type="$3"
  _linear_check_env "link_issues" || return 1

  tera_log "tracker.link_issues" "from=$from_key" "to=$to_key" "type=$link_type" >&2

  case "$link_type" in
    blocks|depends_on|relates_to|tested_by) ;;
    *)
      printf '{"ok":false,"reason":"usage_error","detail":"link_type must be blocks, depends_on, relates_to or tested_by","operation":"link_issues"}\n'
      return 2
      ;;
  esac

  # Resolve both issue IDs from their identifiers.
  local resolve_both
  resolve_both=$(python3 -c "
import json, sys
from_key, to_key = sys.argv[1], sys.argv[2]
q = f'''query {{
  a: issue(id: \"{from_key}\") {{ id }}
  b: issue(id: \"{to_key}\") {{ id }}
}}'''
print(json.dumps({'query': q}))
" "$from_key" "$to_key")

  local resolve_response
  if ! resolve_response=$(_linear_gql "$resolve_both" 2>&1); then
    printf '{"ok":false,"reason":"issue_resolve_failed","operation":"link_issues"}\n'
    return 1
  fi

  local from_id to_id
  from_id=$(printf '%s' "$resolve_response" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('data',{}).get('a',{}).get('id',''))" 2>/dev/null || printf '')
  to_id=$(printf '%s' "$resolve_response" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('data',{}).get('b',{}).get('id',''))" 2>/dev/null || printf '')

  if [ -z "$from_id" ] || [ -z "$to_id" ]; then
    printf '{"ok":false,"reason":"issue_not_found","operation":"link_issues"}\n'
    return 1
  fi

  local payload
  payload=$(python3 -c "
import json, sys
from_id, to_id, link_type = sys.argv[1], sys.argv[2], sys.argv[3]
# IssueRelationType is an enum (unquoted): issueId blocks relatedIssueId, so depends_on swaps the ends.
if link_type == 'depends_on':
    from_id, to_id = to_id, from_id
rel_type = 'blocks' if link_type in ('blocks', 'depends_on') else 'related'
q = f'''mutation {{
  issueRelationCreate(input: {{
    issueId: \"{from_id}\"
    relatedIssueId: \"{to_id}\"
    type: {rel_type}
  }}) {{
    success issueRelation {{ id }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$from_id" "$to_id" "$link_type")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_link_failed","detail":"%s","operation":"link_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"link_issues","from":"%s","to":"%s","type":"%s"}\n' \
    "$from_key" "$to_key" "$link_type"
}

# tera_tracker_transition <issue_key> <transition_name>
tera_tracker_transition() {
  local issue_key="$1"
  local transition_name="$2"
  _linear_check_env "transition" || return 1

  tera_log "tracker.transition" "issue=$issue_key" "to=$transition_name" >&2

  # Find the workflow state ID by name within the team.
  local states_payload
  states_payload=$(python3 -c "
import json, sys
name = sys.argv[1]
q = f'''query {{
  workflowStates(filter: {{name: {{eq: {json.dumps(name)}}}}}) {{
    nodes {{ id name }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$transition_name")

  local states_response
  if ! states_response=$(_linear_gql "$states_payload" 2>&1); then
    printf '{"ok":false,"reason":"state_lookup_failed","operation":"transition"}\n'
    return 1
  fi

  local state_id
  state_id=$(printf '%s' "$states_response" | python3 -c \
    "import sys,json; nodes=json.load(sys.stdin).get('data',{}).get('workflowStates',{}).get('nodes',[]); print(nodes[0]['id'] if nodes else '')" \
    2>/dev/null || printf '')

  if [ -z "$state_id" ]; then
    printf '{"ok":false,"reason":"state_not_found","name":"%s","operation":"transition"}\n' "$transition_name"
    return 1
  fi

  # Update the issue state.
  tera_tracker_update_issue "$issue_key" "stateId" "$state_id" >/dev/null

  printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s"}\n' "$issue_key" "$transition_name"
}

# tera_tracker_close_sprint <sprint_id>
tera_tracker_close_sprint() {
  local sprint_id="$1"
  _linear_check_env "close_sprint" || return 1

  tera_log "tracker.close_sprint" "sprint=$sprint_id" >&2

  local payload
  payload=$(python3 -c "
import json, sys
cycle_id = sys.argv[1]
q = f'''mutation {{
  cycleUpdate(id: \"{cycle_id}\", input: {{completedAt: \"now\"}}) {{
    success cycle {{ id name }}
  }}
}}'''
print(json.dumps({'query': q}))
" "$sprint_id")

  local response
  if ! response=$(_linear_gql "$payload" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"linear_close_sprint_failed","detail":"%s","operation":"close_sprint"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"close_sprint","sprint_id":"%s"}\n' "$sprint_id"
}

# tera_tracker_create_companion_test <story_key>
tera_tracker_create_companion_test() {
  local story_key="$1"
  _linear_check_env "create_companion_test" || return 1

  local project_key="${story_key%%-*}"
  local body_text="Companion test for $story_key"

  local out
  if ! out=$(tera_tracker_create_issue "$project_key" "Test" "Test companion: $story_key" "$body_text"); then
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
