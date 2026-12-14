#!/usr/bin/env bash
# tracker=jira — wraps the Jira REST API v3 via curl.
#
# Required env vars:
#   JIRA_BASE_URL    — e.g. https://yourorg.atlassian.net
#   JIRA_USER_EMAIL  — Atlassian account email
#   JIRA_API_TOKEN   — Atlassian API token (never logged)
#
# See adapters/tracker/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

# _jira_check_env — fail fast with structured JSON if a required var is absent.
_jira_check_env() {
  local op="$1"
  for var in JIRA_BASE_URL JIRA_USER_EMAIL JIRA_API_TOKEN; do
    if [ -z "${!var:-}" ]; then
      printf '{"ok":false,"reason":"env_not_set","var":"%s","operation":"%s"}\n' "$var" "$op"
      return 1
    fi
  done
  return 0
}

# _jira_auth — emit the base64-encoded Basic auth credential (never logged).
_jira_auth() {
  printf '%s:%s' "$JIRA_USER_EMAIL" "$JIRA_API_TOKEN" | base64 | tr -d '\n'
}

# _jira_curl_base <url> <method> [body_json]
# Internal: executes a Jira API call to an already-fully-constructed URL.
_jira_curl_base() {
  local url="$1"
  local method="$2"
  local body="${3:-}"
  local auth
  auth=$(_jira_auth)

  local curl_args=(
    --silent --show-error
    --request "$method"
    --header "Authorization: Basic $auth"
    --header "Content-Type: application/json"
    --header "Accept: application/json"
    --write-out '\n__HTTP_STATUS__%{http_code}'
    "$url"
  )

  if [ -n "$body" ]; then
    curl_args+=(--data "$body")
  fi

  local raw
  raw=$(curl "${curl_args[@]}")

  local http_status
  http_status=$(printf '%s' "$raw" | tail -n1 | sed 's/__HTTP_STATUS__//')
  local response
  response=$(printf '%s' "$raw" | sed '$d')

  if [ "$http_status" -lt 200 ] || [ "$http_status" -ge 300 ]; then
    local escaped; escaped=$(tera_json_escape "$response")
    printf '{"ok":false,"reason":"http_error","status":%s,"detail":"%s"}\n' \
      "$http_status" "$escaped"
    return 1
  fi

  printf '%s' "$response"
}

# _jira_curl <method> <path> [body_json]
# Calls the Jira REST API v3 (/rest/api/3 prefix applied automatically).
_jira_curl() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  _jira_curl_base "${JIRA_BASE_URL}/rest/api/3${path}" "$method" "$body"
}

# _jira_agile_curl <method> <path> [body_json]
# Calls the Jira Software Agile API (/rest/agile/1.0 prefix applied automatically).
_jira_agile_curl() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  _jira_curl_base "${JIRA_BASE_URL}/rest/agile/1.0${path}" "$method" "$body"
}

# Python helpers shared by the functions below that read or write Atlassian
# Document Format (Jira comment and description bodies).
_JIRA_ADF_PY='
def adf_text(node):
    if node is None:
        return None
    if isinstance(node, str):
        return node
    parts = []
    def walk(n, out):
        # Headings and list items keep their markdown marks, so a reader can tell sections and items apart.
        if n.get("type") == "heading":
            out.append("#" * int((n.get("attrs") or {}).get("level", 2)) + " ")
        elif n.get("type") == "listItem":
            out.append("- ")
        if n.get("type") == "text":
            out.append(n.get("text", ""))
        for c in n.get("content", []) or []:
            walk(c, out)
        if n.get("type") in ("paragraph", "heading", "listItem", "codeBlock"):
            out.append("\n")
    walk(node, parts)
    text = "".join(parts).strip()
    return text or None

def markdown_to_adf(text):
    content, fence = [], None
    for line in text.split("\n"):
        if line.startswith("```"):
            if fence is None:
                fence = {"type": "codeBlock", "attrs": {"language": line[3:].strip() or "text"}, "content": [{"type": "text", "text": ""}]}
            else:
                fence["content"][0]["text"] = fence["content"][0]["text"].rstrip("\n")
                content.append(fence)
                fence = None
        elif fence is not None:
            fence["content"][0]["text"] += line + "\n"
        elif line.strip():
            content.append({"type": "paragraph", "content": [{"type": "text", "text": line}]})
    return {"type": "doc", "version": 1, "content": content}
'

# Search results -> the normalized issues of tracker-assigned.schema.yaml, shared by
# list_assigned and list_available so both read the provider payload the same way.
_JIRA_ISSUES_PY='
def jira_kind(t):
    t = t or {}
    name = (t.get("name") or "").lower()
    if t.get("subtask"):
        return "subtask"
    if t.get("hierarchyLevel") == 1 or name == "epic":
        return "epic"
    if "bug" in name or "defect" in name:
        return "bug"
    return "story" if "story" in name else "task"

def jira_sprint(values):
    # A ticket can carry several sprints (carried over): the active one, else the next, else the last.
    sprints = [v for v in values or [] if isinstance(v, dict) and v.get("name") and str(v.get("state", "")).lower() in ("active", "future", "closed")]
    for state in ("active", "future"):
        hit = sorted((v for v in sprints if str(v["state"]).lower() == state), key=lambda v: (v.get("startDate") or "", v.get("id") or 0))
        if hit:
            return hit[0]
    return sprints[-1] if sprints else None

def jira_issues(data, base, sprint_field=None):
    issues = []
    for it in data.get("issues", []):
        f = it.get("fields", {})
        extra = {}
        if f.get("issuetype"):
            extra["type"] = {"kind": jira_kind(f["issuetype"]), "name": f["issuetype"].get("name") or jira_kind(f["issuetype"])}
        parent = f.get("parent") or {}
        pf = parent.get("fields") or {}
        # Only an epic-level parent is the container a backlog groups by; a sub-task'"'"'s parent is its story.
        if parent.get("key") and jira_kind(pf.get("issuetype")) == "epic":
            extra["epic"] = {"key": parent["key"], "title": pf.get("summary") or parent["key"], "url": "{}/browse/{}".format(base.rstrip("/"), parent["key"])}
        sprint = jira_sprint(f.get(sprint_field)) if sprint_field else None
        if sprint:
            extra["sprint"] = {"id": str(sprint.get("id") or sprint["name"]), "name": sprint["name"], "state": str(sprint["state"]).lower()}
        prio = (f.get("priority") or {}).get("id")
        blockers = [l["inwardIssue"] for l in f.get("issuelinks", []) or []
                    if l.get("inwardIssue") and (l.get("type") or {}).get("inward") == "is blocked by"]
        blocked = [b["key"] for b in blockers]
        # The status of each blocker, so a blocker done outside the factory releases this ticket.
        blocker_states = {b["key"]: b["fields"]["status"]["name"] for b in blockers if ((b.get("fields") or {}).get("status") or {}).get("name")}
        # Done by its status category, whatever the workflow calls the status (Closed, Resolved, Won'"'"'t Do).
        blocker_done = [b["key"] for b in blockers if (((b.get("fields") or {}).get("status") or {}).get("statusCategory") or {}).get("key") == "done"]
        issues.append({
            "key": it["key"],
            "title": f.get("summary") or it["key"],
            "description": adf_text(f.get("description")),
            "state": (f.get("status") or {}).get("name") or "unknown",
            "labels": f.get("labels") or [],
            "url": "{}/browse/{}".format(base.rstrip("/"), it["key"]),
            "priority": int(prio) if prio and str(prio).isdigit() else None,
            "updated_at": f.get("updated"),
            "blocked_by": blocked,
            "blocker_states": blocker_states,
            "blocker_done": blocker_done,
            # Jira has one assignee (terafactory account), so no one else is assigned.
            "reporter": (f.get("reporter") or {}).get("emailAddress") or (f.get("reporter") or {}).get("accountId"),
            "assignees": [],
            **extra,
        })
    return issues
'

# tera_tracker_list_sprints <project_key> <state>
tera_tracker_list_sprints() {
  local project_key="$1"
  local state="$2"
  _jira_check_env "list_sprints" || return 1

  tera_log "tracker.list_sprints" "project=$project_key" "state=$state" >&2

  # Step 1: find the scrum board for this project.
  local boards_raw
  if ! boards_raw=$(_jira_agile_curl GET "/board?projectKeyOrId=${project_key}&type=scrum" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$boards_raw")
    printf '{"ok":false,"reason":"jira_boards_failed","detail":"%s","operation":"list_sprints"}\n' "$escaped"
    return 1
  fi

  local board_id
  board_id=$(printf '%s' "$boards_raw" | python3 -c \
    "import sys,json; d=json.load(sys.stdin); vals=d.get('values',[]); print(vals[0]['id'] if vals else '')" \
    2>/dev/null || printf '')

  if [ -z "$board_id" ]; then
    printf '{"ok":false,"reason":"board_not_found","project":"%s","operation":"list_sprints"}\n' "$project_key"
    return 1
  fi

  # Step 2: list sprints on that board, optionally filtered by state.
  local sprint_path="/board/${board_id}/sprint"
  if [ "$state" != "all" ]; then
    sprint_path="${sprint_path}?state=${state}"
  fi

  local sprints_raw
  if ! sprints_raw=$(_jira_agile_curl GET "$sprint_path" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$sprints_raw")
    printf '{"ok":false,"reason":"jira_sprints_failed","detail":"%s","operation":"list_sprints"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"list_sprints","project":"%s","sprints":%s}\n' \
    "$project_key" "$sprints_raw"
}

# tera_tracker_get_sprint_issues <sprint_id>
tera_tracker_get_sprint_issues() {
  local sprint_id="$1"
  _jira_check_env "get_sprint_issues" || return 1

  tera_log "tracker.get_sprint_issues" "sprint=$sprint_id" >&2

  local raw
  if ! raw=$(_jira_agile_curl GET "/sprint/${sprint_id}/issue?maxResults=200" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_sprint_issues_failed","detail":"%s","operation":"get_sprint_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_sprint_issues","sprint_id":"%s","issues":%s}\n' \
    "$sprint_id" "$raw"
}

# tera_tracker_get_issue <issue_key>
tera_tracker_get_issue() {
  local issue_key="$1"
  _jira_check_env "get_issue" || return 1

  tera_log "tracker.get_issue" "issue=$issue_key" >&2

  local raw
  if ! raw=$(_jira_curl GET "/issue/${issue_key}?fields=summary,description,status,issuetype,assignee,priority,labels,comment" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_get_issue_failed","detail":"%s","operation":"get_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"get_issue","issue":%s}\n' "$raw"
}

# How many pages of one search are read, and how many issues a page holds: 1,000 tickets, which no backlog a person
# can choose from is longer than; a longer one is said to be cut (`truncated`), never silently shortened.
_JIRA_SEARCH_MAX_PAGES=10
_JIRA_SEARCH_PAGE_SIZE=100
# A ticket's comments are read the same way: Jira's largest comment page, ten of them.
_JIRA_COMMENT_MAX_PAGES=10
_JIRA_COMMENT_PAGE_SIZE=100

# _jira_search_pages <search_body_json>
# POSTs /search/jql page by page (nextPageToken) and prints one merged answer,
# {"issues":[...],"truncated":bool}. Returns 1 with the provider's words on
# stdout when a page fails.
_jira_search_pages() {
  local body="$1" token="" pages=0 acc raw page_body out
  acc=$(mktemp)
  printf '{"issues":[],"truncated":false}' > "$acc"
  while :; do
    page_body=$(printf '%s' "$body" | python3 -c '
import json, sys
b = json.load(sys.stdin)
b["maxResults"] = int(sys.argv[2])
if sys.argv[1]:
    b["nextPageToken"] = sys.argv[1]
print(json.dumps(b))
' "$token" "$_JIRA_SEARCH_PAGE_SIZE")
    if ! raw=$(_jira_curl POST "/search/jql" "$page_body" 2>&1); then
      rm -f "$acc"
      printf '%s' "$raw"
      return 1
    fi
    pages=$((pages + 1))
    # The merged answer is kept in a file: a thousand tickets with their descriptions do not fit one argument.
    out=$(printf '%s' "$raw" | python3 -c '
import json, sys
path = sys.argv[1]
acc = json.load(open(path))
page = json.load(sys.stdin)
acc["issues"] += page.get("issues", [])
token = page.get("nextPageToken") or ""
last = bool(page.get("isLast", not token))
acc["truncated"] = bool(token) and not last
json.dump(acc, open(path, "w"))
print("" if last else token)
' "$acc") || { rm -f "$acc"; printf '%s' "the search answer was not readable"; return 1; }
    token="$out"
    [ -n "$token" ] || break
    [ "$pages" -lt "$_JIRA_SEARCH_MAX_PAGES" ] || break
  done
  cat "$acc"
  rm -f "$acc"
}

# tera_tracker_list_assigned <assignee> [project_key]
# Open tickets (status category not Done) assigned to <assignee> (account id,
# email or name), normalized to contracts/tracker-assigned.schema.yaml.
tera_tracker_list_assigned() {
  local assignee="$1"
  local project_key="${2:-}"
  _jira_check_env "list_assigned" || return 1

  tera_log "tracker.list_assigned" "assignee=$assignee" "project=$project_key" >&2

  local body
  body=$(python3 -c "
import json, sys
assignee, project = sys.argv[1], sys.argv[2]
esc = lambda v: v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"')
jql = 'assignee = \"{}\" AND statusCategory != Done'.format(esc(assignee))
if project:
    jql = 'project = \"{}\" AND '.format(esc(project)) + jql
jql += ' ORDER BY priority DESC, created ASC'
print(json.dumps({'jql': jql, 'maxResults': 100, 'fields': ['summary', 'description', 'status', 'labels', 'priority', 'updated', 'issuelinks', 'reporter']}))
" "$assignee" "$project_key")

  local raw
  if ! raw=$(_jira_search_pages "$body"); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_search_failed","detail":"%s","operation":"list_assigned"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$raw" | python3 -c "$_JIRA_ADF_PY
$_JIRA_ISSUES_PY
import json, sys
base, assignee = sys.argv[1], sys.argv[2]
print(json.dumps({'ok': True, 'operation': 'list_assigned', 'assignee': assignee, 'issues': jira_issues(json.load(sys.stdin), base)}))
" "$JIRA_BASE_URL" "$assignee"
}

# _jira_sprint_field
# Prints the id of the site's sprint field (Jira Software's gh-sprint custom
# field; its id differs per site, so it is looked up, never assumed), or
# nothing when the site has none or the lookup fails.
_jira_sprint_field() {
  local raw
  if ! raw=$(_jira_curl GET "/field" 2>&1); then
    tera_log "tracker.sprint_field_unavailable" >&2
    return 0
  fi
  printf '%s' "$raw" | python3 -c "
import json, sys
try:
    fields = json.load(sys.stdin)
except ValueError:
    fields = []
ids = [f.get('id') for f in fields if isinstance(f, dict) and (f.get('schema') or {}).get('custom') == 'com.pyxis.greenhopper.jira:gh-sprint' and f.get('id')]
print(ids[0] if ids else '')
"
}

# tera_tracker_list_available <project_key> <states_csv> <exclude_assignee>
# Open tickets in the given statuses that terafactory's account does not
# hold yet — what the floor's Backlog offers for intake, with each
# one's type, epic and sprint.
tera_tracker_list_available() {
  local project_key="$1"
  local states_csv="$2"
  local exclude="${3:-}"
  _jira_check_env "list_available" || return 1

  tera_log "tracker.list_available" "project=$project_key" "states=$states_csv" >&2

  local sprint_field
  sprint_field=$(_jira_sprint_field)

  local body
  body=$(python3 -c "
import json, sys
project, states, exclude = sys.argv[1], sys.argv[2], sys.argv[3]
esc = lambda v: v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"')
names = [s.strip() for s in states.split(',') if s.strip()]
# Epics are containers, not units of work the factory builds.
jql = 'statusCategory != Done AND issuetype != Epic'
if project:
    jql = 'project = \"{}\" AND '.format(esc(project)) + jql
if names:
    jql += ' AND status in ({})'.format(', '.join('\"{}\"'.format(esc(n)) for n in names))
if exclude:
    jql += ' AND (assignee is EMPTY OR assignee != \"{}\")'.format(esc(exclude))
jql += ' ORDER BY priority DESC, created ASC'
fields = ['summary', 'description', 'status', 'labels', 'priority', 'updated', 'issuelinks', 'reporter', 'issuetype', 'parent'] + ([sys.argv[4]] if sys.argv[4] else [])
print(json.dumps({'jql': jql, 'maxResults': 100, 'fields': fields}))
" "$project_key" "$states_csv" "$exclude" "$sprint_field")

  local raw
  if ! raw=$(_jira_search_pages "$body"); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_search_failed","detail":"%s","operation":"list_available"}\n' "$escaped"
    return 1
  fi

  printf '%s' "$raw" | python3 -c "$_JIRA_ADF_PY$_JIRA_ISSUES_PY
import json, sys
base, states = sys.argv[1], sys.argv[2]
data = json.load(sys.stdin)
out = {'ok': True, 'operation': 'list_available', 'states': [s.strip() for s in states.split(',') if s.strip()], 'issues': jira_issues(data, base, sys.argv[3] or None)}
if data.get('truncated'):
    out['truncated'] = True
print(json.dumps(out))
" "$JIRA_BASE_URL" "$states_csv" "$sprint_field"
}

# tera_tracker_assign <issue_key> <assignee>
# Assigns the ticket to <assignee> (an account id), which is how work enters
# the factory from a networked tracker (ADR-045); the floor's drag-and-drop
# intake calls it.
tera_tracker_assign() {
  local issue_key="$1"
  local assignee="$2"
  _jira_check_env "assign" || return 1

  tera_log "tracker.assign" "issue=$issue_key" >&2

  local body
  body=$(python3 -c "import json, sys; print(json.dumps({'accountId': sys.argv[1]}))" "$assignee")
  local raw
  if ! raw=$(_jira_curl PUT "/issue/${issue_key}/assignee" "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_assign_failed","detail":"%s","operation":"assign"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"assign","issue_key":"%s","assignee":"%s"}\n' "$issue_key" "$(tera_json_escape "$assignee")"
}

# tera_tracker_unassign <issue_key> [assignee]
# Leaves the issue with no assignee (a ticket given back to the
# backlog is no longer the factory's). The assignee is not needed in Jira.
tera_tracker_unassign() {
  local issue_key="$1"
  _jira_check_env "unassign" || return 1

  tera_log "tracker.unassign" "issue=$issue_key" >&2

  local raw
  if ! raw=$(_jira_curl PUT "/issue/${issue_key}/assignee" '{"accountId":null}' 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_unassign_failed","detail":"%s","operation":"unassign"}\n' "$escaped"
    return 1
  fi
  printf '{"ok":true,"operation":"unassign","issue_key":"%s"}\n' "$issue_key"
}

# tera_tracker_discover [project_key]
# What the credentials can see, so a person connecting Jira gives only the
# site, email and token: the token's own account (the assignee the
# factory works as), the projects it can browse, and, for <project_key> or the
# only project, every status with its category (new | indeterminate | done).
tera_tracker_discover() {
  local project_key="${1:-}"
  _jira_check_env "discover" || return 1

  tera_log "tracker.discover" "project=$project_key" >&2

  local me projects
  if ! me=$(_jira_curl GET "/myself"); then
    printf '{"ok":false,"reason":"login_refused","operation":"discover","detail":"%s"}\n' "$(tera_json_escape "$me")"
    return 1
  fi
  if ! projects=$(_jira_curl GET "/project/search?maxResults=100&orderBy=name"); then
    printf '{"ok":false,"reason":"jira_discover_failed","operation":"discover","detail":"%s"}\n' "$(tera_json_escape "$projects")"
    return 1
  fi
  local chosen
  chosen=$(python3 -c "
import json, sys
wanted, projects = sys.argv[1], json.loads(sys.argv[2]).get('values', [])
keys = [p.get('key') for p in projects if p.get('key')]
print(wanted if wanted in keys else (keys[0] if len(keys) == 1 and not wanted else ''))
" "$project_key" "$projects")
  local statuses='[]'
  if [ -n "$chosen" ]; then
    if ! statuses=$(_jira_curl GET "/project/${chosen}/statuses"); then
      printf '{"ok":false,"reason":"jira_discover_failed","operation":"discover","detail":"%s"}\n' "$(tera_json_escape "$statuses")"
      return 1
    fi
  fi
  python3 -c "
import json, sys
me, projects, chosen, by_type = json.loads(sys.argv[1]), json.loads(sys.argv[2]).get('values', []), sys.argv[3], json.loads(sys.argv[4])
seen, statuses = set(), []
# Statuses come per issue type; each name once, in the order Jira lists them.
for issue_type in by_type:
    for st in issue_type.get('statuses', []):
        name = st.get('name')
        if name and name not in seen:
            seen.add(name)
            statuses.append({'name': name, 'category': (st.get('statusCategory') or {}).get('key', 'indeterminate')})
print(json.dumps({
    'ok': True, 'operation': 'discover',
    'account': {'id': me.get('accountId', ''), 'name': me.get('displayName', '')},
    'projects': [{'key': p['key'], 'name': p.get('name', p['key'])} for p in projects if p.get('key')],
    'project': chosen or None,
    'statuses': statuses,
}))
" "$me" "$projects" "$chosen" "$statuses"
}

# tera_tracker_upsert_status <issue_key> <body>
# Writes terafactory's one status comment on the ticket (FR-INTAKE-03):
# edits the comment whose text starts with the body's first line (the
# status marker), or creates it. Never a second status comment.
tera_tracker_upsert_status() {
  local issue_key="$1"
  local body="$2"
  _jira_check_env "upsert_status" || return 1

  tera_log "tracker.upsert_status" "issue=$issue_key" >&2

  local comments
  if ! comments=$(_jira_curl GET "/issue/${issue_key}/comment?maxResults=100" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$comments")
    printf '{"ok":false,"reason":"jira_comments_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
    return 1
  fi

  local plan
  plan=$(printf '%s' "$comments" | python3 -c "$_JIRA_ADF_PY
import json, sys
body = sys.argv[1]
marker = body.split('\n', 1)[0]
found = next((c['id'] for c in json.load(sys.stdin).get('comments', []) if (adf_text(c.get('body')) or '').startswith(marker)), '')
print(found)
print(json.dumps({'body': markdown_to_adf(body)}))
" "$body")
  local comment_id payload
  comment_id=$(printf '%s\n' "$plan" | sed -n '1p')
  payload=$(printf '%s\n' "$plan" | sed -n '2p')

  local raw created
  if [ -n "$comment_id" ]; then
    created=false
    raw=$(_jira_curl PUT "/issue/${issue_key}/comment/${comment_id}" "$payload" 2>&1) || {
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"jira_comment_update_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
      return 1
    }
  else
    created=true
    raw=$(_jira_curl POST "/issue/${issue_key}/comment" "$payload" 2>&1) || {
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"jira_comment_create_failed","detail":"%s","operation":"upsert_status"}\n' "$escaped"
      return 1
    }
    comment_id=$(printf '%s' "$raw" | python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || printf '')
  fi
  printf '{"ok":true,"operation":"upsert_status","issue_key":"%s","comment_id":"%s","created":%s}\n' "$issue_key" "$comment_id" "$created"
}

# tera_tracker_update_issue <issue_key> <field> <value>
tera_tracker_update_issue() {
  local issue_key="$1"
  local field="$2"
  local value="$3"
  _jira_check_env "update_issue" || return 1

  tera_log "tracker.update_issue" "issue=$issue_key" "field=$field" >&2

  local body
  # Jira update uses {"fields": {"<field>": <value>}}. For plain strings
  # the value must be wrapped appropriately.
  body=$(python3 -c "
import json, sys
field, value = sys.argv[1], sys.argv[2]
# Attempt numeric first, then plain string.
try:
    v = int(value)
except ValueError:
    v = value
print(json.dumps({'fields': {field: v}}))
" "$field" "$value")

  local raw
  if ! raw=$(_jira_curl PUT "/issue/${issue_key}" "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_update_failed","detail":"%s","operation":"update_issue"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"update_issue","issue_key":"%s","field":"%s"}\n' "$issue_key" "$field"
}

# tera_tracker_add_comment <issue_key> <comment_body>
tera_tracker_add_comment() {
  local issue_key="$1"
  local body_text="$2"
  _jira_check_env "add_comment" || return 1

  tera_log "tracker.add_comment" "issue=$issue_key" >&2

  # Jira v3 comment uses Atlassian Document Format (ADF).
  local body
  body=$(python3 -c "
import json, sys
text = sys.argv[1]
doc = {
  'body': {
    'type': 'doc',
    'version': 1,
    'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': text}]}]
  }
}
print(json.dumps(doc))
" "$body_text")

  local raw
  if ! raw=$(_jira_curl POST "/issue/${issue_key}/comment" "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_comment_failed","detail":"%s","operation":"add_comment"}\n' "$escaped"
    return 1
  fi

  # The comment's id, time and author, so a reply after it can be told from what came before.
  printf '%s' "$raw" | python3 -c '
import json, sys
try:
    c = json.load(sys.stdin)
except ValueError:
    c = {}
out = {"ok": True, "operation": "add_comment", "issue_key": sys.argv[1], "comment_id": str(c.get("id", ""))}
if c.get("created"):
    out["created_at"] = c["created"]
author = (c.get("author") or {}).get("accountId")
if author:
    out["author"] = author
print(json.dumps(out))
' "$issue_key"
}

# tera_tracker_list_comments <issue_key>
# The ticket's comments, oldest first, bodies flattened from ADF to text
# (contracts/tracker-comments.schema.yaml). Reads every page up to
# _JIRA_COMMENT_MAX_PAGES; past that the answer says truncated.
tera_tracker_list_comments() {
  local issue_key="$1"
  _jira_check_env "list_comments" || return 1

  tera_log "tracker.list_comments" "issue=$issue_key" >&2

  local acc start=0 pages=0 raw next
  acc=$(mktemp)
  printf '{"comments":[],"truncated":false}' > "$acc"
  while :; do
    if ! raw=$(_jira_curl GET "/issue/${issue_key}/comment?orderBy=created&startAt=${start}&maxResults=${_JIRA_COMMENT_PAGE_SIZE}" 2>&1); then
      rm -f "$acc"
      local escaped; escaped=$(tera_json_escape "$raw")
      printf '{"ok":false,"reason":"jira_comments_failed","detail":"%s","operation":"list_comments"}\n' "$escaped"
      return 1
    fi
    pages=$((pages + 1))
    next=$(printf '%s' "$raw" | python3 -c "$_JIRA_ADF_PY
import json, sys
path = sys.argv[1]
acc = json.load(open(path))
page = json.load(sys.stdin)
got = page.get('comments', [])
for c in got:
    a = c.get('author') or {}
    acc['comments'].append({'id': str(c['id']), 'author': a.get('accountId') or a.get('emailAddress') or None, 'author_name': a.get('displayName'), 'created_at': c.get('created') or '', 'body': adf_text(c.get('body')) or ''})
seen = int(page.get('startAt', 0)) + len(got)
more = bool(got) and seen < int(page.get('total', 0))
acc['truncated'] = more
json.dump(acc, open(path, 'w'))
print(seen if more else '')
" "$acc") || { rm -f "$acc"; printf '{"ok":false,"reason":"jira_comments_unreadable","operation":"list_comments"}\n'; return 1; }
    [ -n "$next" ] || break
    [ "$pages" -lt "$_JIRA_COMMENT_MAX_PAGES" ] || break
    start="$next"
  done

  python3 -c '
import json, sys
acc = json.load(open(sys.argv[1]))
out = {"ok": True, "schema_version": 1, "operation": "list_comments", "issue_key": sys.argv[2], "comments": acc["comments"]}
if acc["truncated"]:
    out["truncated"] = True
print(json.dumps(out))
' "$acc" "$issue_key"
  rm -f "$acc"
}

# tera_tracker_attach_artifact <issue_key> <local_path> <kind>
tera_tracker_attach_artifact() {
  local issue_key="$1"
  local local_path="$2"
  local kind="$3"
  _jira_check_env "attach_artifact" || return 1

  if [ ! -f "$local_path" ]; then
    printf '{"ok":false,"reason":"file_not_found","path":"%s","operation":"attach_artifact"}\n' "$local_path"
    return 1
  fi

  tera_log "tracker.attach_artifact" "issue=$issue_key" "kind=$kind" >&2

  local auth
  auth=$(_jira_auth)
  local url="${JIRA_BASE_URL}/rest/api/3/issue/${issue_key}/attachments"
  local filename
  filename=$(basename "$local_path")

  local raw
  raw=$(curl --silent --show-error \
    --request POST \
    --header "Authorization: Basic $auth" \
    --header "X-Atlassian-Token: no-check" \
    --header "Accept: application/json" \
    --form "file=@${local_path};filename=${kind}-${filename}" \
    "$url")

  local attachment_id
  attachment_id=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; d=json.load(sys.stdin); print(d[0]['id'] if isinstance(d,list) and d else '')" 2>/dev/null || printf '')

  printf '{"ok":true,"operation":"attach_artifact","issue_key":"%s","kind":"%s","attachment_id":"%s"}\n' \
    "$issue_key" "$kind" "$attachment_id"
}

# tera_tracker_get_artifact <issue_key> <kind>
# Downloads the first attachment whose filename starts with <kind>- from the
# Jira issue, writes it to .terafactory/artifacts/tracker/<issue_key>/, and
# returns {"ok":true,"artifact":"<local-path>",...}.
tera_tracker_get_artifact() {
  local issue_key="$1"
  local kind="$2"
  _jira_check_env "get_artifact" || return 1

  tera_log "tracker.get_artifact" "issue=$issue_key" "kind=$kind" >&2

  local auth
  auth=$(_jira_auth)

  # List attachments on the issue.
  local raw_issue
  raw_issue=$(curl --silent --show-error \
    --request GET \
    --header "Authorization: Basic $auth" \
    --header "Accept: application/json" \
    "${JIRA_BASE_URL}/rest/api/3/issue/${issue_key}?fields=attachment" 2>&1) || {
    local escaped; escaped=$(tera_json_escape "$raw_issue")
    printf '{"ok":false,"reason":"jira_api_failed","detail":"%s","operation":"get_artifact"}\n' "$escaped"
    return 1
  }

  # Extract the content URL for the first attachment matching <kind>-.
  local content_url
  content_url=$(printf '%s' "$raw_issue" | python3 -c "
import sys, json
d = json.load(sys.stdin)
attachments = d.get('fields', {}).get('attachment', []) or []
kind = sys.argv[1]
for a in attachments:
    if a.get('filename', '').startswith(kind + '-'):
        print(a.get('content', ''))
        break
" "$kind" 2>/dev/null || printf '')

  if [ -z "$content_url" ]; then
    printf '{"ok":false,"reason":"artifact_not_found","issue_key":"%s","kind":"%s","operation":"get_artifact"}\n' \
      "$issue_key" "$kind"
    return 1
  fi

  local root
  root=$(tera_root) || return 1
  local dest_dir="$root/.terafactory/artifacts/tracker/$issue_key"
  mkdir -p "$dest_dir"
  local dest="$dest_dir/${kind}-artifact.yaml"

  curl --silent --show-error \
    --request GET \
    --header "Authorization: Basic $auth" \
    --output "$dest" \
    "$content_url" >/dev/null 2>&1 || {
    printf '{"ok":false,"reason":"artifact_download_failed","operation":"get_artifact"}\n'
    return 1
  }

  printf '{"ok":true,"operation":"get_artifact","issue_key":"%s","kind":"%s","artifact":"%s"}\n' \
    "$issue_key" "$kind" "$dest"
}

# _jira_resolve_issue_type <logical_or_literal>
# Translate a terafactory logical issue type (epic/story/task/bug/test) to
# the Jira issue type name configured via TERA_TRACKER_TYPE_*. Anything
# that doesn't match a known logical name is passed through as a literal —
# preserves backward-compatibility with callers that already pass actual
# Jira names.
_jira_resolve_issue_type() {
  local logical="$1"
  case "$logical" in
    epic)  printf '%s' "${TERA_TRACKER_TYPE_EPIC:-Epic}" ;;
    story) printf '%s' "${TERA_TRACKER_TYPE_STORY:-Story}" ;;
    task)  printf '%s' "${TERA_TRACKER_TYPE_TASK:-Task}" ;;
    bug)   printf '%s' "${TERA_TRACKER_TYPE_BUG:-Bug}" ;;
    test)  printf '%s' "${TERA_TRACKER_TYPE_TEST:-Test}" ;;
    *)     printf '%s' "$logical" ;;
  esac
}

# _jira_list_issuetypes <project_key>
# Returns a JSON array of available issue type names for the project, or
# an empty array if the lookup fails. Used to enrich create_issue failure
# messages when the configured issue type name doesn't match the project's
# Jira config (next-gen / team-managed projects often customise these).
_jira_list_issuetypes() {
  local project_key="$1"
  local raw
  if ! raw=$(_jira_curl GET "/project/${project_key}" 2>/dev/null); then
    printf '[]'
    return 0
  fi
  printf '%s' "$raw" | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
    types = d.get("issueTypes", [])
    print(json.dumps([t.get("name", "") for t in types if t.get("name")]))
except Exception:
    print("[]")
' 2>/dev/null || printf '[]'
}

# tera_tracker_create_issue <project_key> <type> <summary> <description> [parent_key]
#
# <type> is a terafactory logical name (epic/story/task/bug/test) — translated
# via TERA_TRACKER_TYPE_* env vars to the actual Jira issue type name. Literal
# Jira names also pass through unchanged.
#
# Optional <parent_key>: when provided and type is not epic, the story/task is
# linked to that parent. We try Jira Cloud's `parent` field first (works for
# both team-managed and modern company-managed projects). If Jira rejects
# the `parent` field (older company-managed projects), we retry without it
# and then POST an update to set customfield_10014 (classic Epic Link field).
tera_tracker_create_issue() {
  local project_key="$1"
  local logical_type="$2"
  local summary="$3"
  local description="$4"
  local parent_key="${5:-}"
  _jira_check_env "create_issue" || return 1

  local issue_type
  issue_type=$(_jira_resolve_issue_type "$logical_type")

  # A story cannot hold stories: a child of a story or task is made under that
  # ticket's own epic and linked back to it; only an epic-level parent is kept.
  local relates_to=""
  if [ -n "$parent_key" ] && [ "$logical_type" != "epic" ]; then
    local parent_raw
    if parent_raw=$(_jira_curl GET "/issue/${parent_key}?fields=issuetype,parent" 2>/dev/null); then
      local resolved
      resolved=$(printf '%s' "$parent_raw" | python3 -c "
import json, sys
f = json.load(sys.stdin).get('fields', {})
level = (f.get('issuetype') or {}).get('hierarchyLevel', 0)
if level >= 1:
    print('keep')
else:
    print('under:' + ((f.get('parent') or {}).get('key') or ''))
" 2>/dev/null || printf 'keep')
      case "$resolved" in
        under:*) relates_to="$parent_key"; parent_key="${resolved#under:}" ;;
      esac
    fi
  fi

  tera_log "tracker.create_issue" "project=$project_key" "logical=$logical_type" "type=$issue_type" "parent=${parent_key:-none}" "relates_to=${relates_to:-none}" >&2

  # Build create body. For epics, include customfield_10011 (Epic Name) — required
  # by classic company-managed projects; silently ignored by team-managed projects.
  # For non-epics with a parent_key, include the `parent` field (Jira Cloud REST v3
  # accepts this for both project types in modern Jira; we fall back to
  # customfield_10014 if Jira rejects it — see retry logic below).
  local body
  body=$(python3 -c "
import json, sys
project, itype, summary, description, parent_key, logical_type = \
    sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]

is_epic = logical_type == 'epic' or itype.lower() in ('epic', 'initiative')

fields = {
    'project': {'key': project},
    'issuetype': {'name': itype},
    'summary': summary,
    'description': {
        'type': 'doc',
        'version': 1,
        'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': description}]}]
    }
}
# Classic Jira company-managed projects require customfield_10011 (Epic Name)
# when creating an Epic. team-managed projects ignore unknown custom fields.
if is_epic:
    fields['customfield_10011'] = summary

# Link to parent epic at creation time (Jira Cloud REST v3 supports 'parent'
# for both team-managed and modern company-managed projects).
if parent_key and not is_epic:
    fields['parent'] = {'key': parent_key}

print(json.dumps({'fields': fields}))
" "$project_key" "$issue_type" "$summary" "$description" "$parent_key" "$logical_type")

  local raw
  local used_classic_fallback=0
  if ! raw=$(_jira_curl POST "/issue" "$body" 2>&1); then
    # Branch A: parent field rejected → classic company-managed project.
    # Retry without `parent`; set epic link via customfield_10014 in a follow-up PUT.
    if [ -n "$parent_key" ] && printf '%s' "$raw" | grep -qiE '"parent"|sub-task|subtask'; then
      local body_no_parent
      body_no_parent=$(python3 -c "
import json, sys
b = json.loads(sys.argv[1])
b['fields'].pop('parent', None)
print(json.dumps(b))
" "$body" 2>/dev/null || printf '%s' "$body")
      if ! raw=$(_jira_curl POST "/issue" "$body_no_parent" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$raw")
        local available='[]'
        if printf '%s' "$raw" | grep -qiE 'issue *type|issuetype'; then
          available=$(_jira_list_issuetypes "$project_key")
        fi
        printf '{"ok":false,"reason":"jira_create_failed","detail":"%s","operation":"create_issue","logical_type":"%s","attempted_type":"%s","available_types":%s}\n' \
          "$escaped" "$logical_type" "$issue_type" "$available"
        return 1
      fi
      used_classic_fallback=1
    # Branch B: customfield_10011 (Epic Name) rejected → next-gen / team-managed project.
    # These projects don't have the Epic Name custom field on any screen. Retry without it.
    elif printf '%s' "$raw" | grep -q 'customfield_10011'; then
      local body_no_epic_name
      body_no_epic_name=$(python3 -c "
import json, sys
b = json.loads(sys.argv[1])
b['fields'].pop('customfield_10011', None)
print(json.dumps(b))
" "$body" 2>/dev/null || printf '%s' "$body")
      if ! raw=$(_jira_curl POST "/issue" "$body_no_epic_name" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$raw")
        local available='[]'
        if printf '%s' "$raw" | grep -qiE 'issue *type|issuetype'; then
          available=$(_jira_list_issuetypes "$project_key")
        fi
        printf '{"ok":false,"reason":"jira_create_failed","detail":"%s","operation":"create_issue","logical_type":"%s","attempted_type":"%s","available_types":%s}\n' \
          "$escaped" "$logical_type" "$issue_type" "$available"
        return 1
      fi
    else
      local escaped; escaped=$(tera_json_escape "$raw")
      # If the failure looks like an issue-type problem, enrich the error with
      # the available issue types so the operator can fix tracker_issue_types.
      local available='[]'
      if printf '%s' "$raw" | grep -qiE 'issue *type|issuetype'; then
        available=$(_jira_list_issuetypes "$project_key")
      fi
      printf '{"ok":false,"reason":"jira_create_failed","detail":"%s","operation":"create_issue","logical_type":"%s","attempted_type":"%s","available_types":%s}\n' \
        "$escaped" "$logical_type" "$issue_type" "$available"
      return 1
    fi
  fi

  local issue_key
  issue_key=$(printf '%s' "$raw" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('key',''))" 2>/dev/null || printf '')

  # Classic Jira fallback: set epic link via customfield_10014 after creation.
  if [ "$used_classic_fallback" = "1" ] && [ -n "$parent_key" ] && [ -n "$issue_key" ]; then
    local link_body
    link_body=$(printf '{"fields":{"customfield_10014":"%s"}}' "$parent_key")
    _jira_curl PUT "/issue/${issue_key}" "$link_body" >/dev/null 2>&1 || true
    tera_log "tracker.create_issue" "classic_epic_link" "issue=$issue_key" "epic=$parent_key" >&2
  fi

  # Linked back to the ticket it was split from, when that ticket could not be its parent.
  if [ -n "$relates_to" ] && [ -n "$issue_key" ]; then
    tera_tracker_link_issues "$issue_key" "$relates_to" relates_to >/dev/null 2>&1 || tera_log "tracker.create_issue" "link_failed" "issue=$issue_key" "relates_to=$relates_to" >&2
  fi

  printf '{"ok":true,"operation":"create_issue","issue_key":"%s"}\n' "$issue_key"
}

# tera_tracker_link_issues <from_key> <to_key> <link_type>
#
# <link_type>: blocks (from blocks to), depends_on (from is blocked by to),
# relates_to, or tested_by (from is the test of to, via the project's test
# link type). Jira names link types ("Blocks"), not their descriptions ("is
# blocked by"), and a link's inwardIssue is the one the outward description
# ("blocks") reads from, so depends_on is a Blocks link with the ends swapped.
tera_tracker_link_issues() {
  local from_key="$1"
  local to_key="$2"
  local link_type="$3"
  _jira_check_env "link_issues" || return 1

  tera_log "tracker.link_issues" "from=$from_key" "to=$to_key" "type=$link_type" >&2

  local jira_link_name inward_key="$from_key" outward_key="$to_key"
  case "$link_type" in
    relates_to)  jira_link_name="Relates" ;;
    blocks)      jira_link_name="Blocks" ;;
    depends_on)  jira_link_name="Blocks"; inward_key="$to_key"; outward_key="$from_key" ;;
    tested_by)
      local types_raw
      if ! types_raw=$(_jira_curl GET "/issueLinkType" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$types_raw")
        printf '{"ok":false,"reason":"jira_link_types_failed","detail":"%s","operation":"link_issues"}\n' "$escaped"
        return 1
      fi
      jira_link_name=$(printf '%s' "$types_raw" | python3 -c '
import json, sys
for t in json.load(sys.stdin).get("issueLinkTypes", []):
    if any("test" in (t.get(k) or "").lower() for k in ("name", "inward", "outward")):
        print(t["name"])
        break
' 2>/dev/null || printf '')
      if [ -z "$jira_link_name" ]; then
        printf '{"ok":false,"reason":"link_type_unavailable","detail":"this Jira site has no test link type","operation":"link_issues"}\n'
        return 1
      fi
      ;;
    *)
      printf '{"ok":false,"reason":"usage_error","detail":"link_type must be blocks, depends_on, relates_to or tested_by","operation":"link_issues"}\n'
      return 2
      ;;
  esac

  local body
  body=$(python3 -c "
import json, sys
inward_key, outward_key, link_name = sys.argv[1], sys.argv[2], sys.argv[3]
print(json.dumps({
  'type': {'name': link_name},
  'inwardIssue': {'key': inward_key},
  'outwardIssue': {'key': outward_key}
}))
" "$inward_key" "$outward_key" "$jira_link_name")

  local raw
  if ! raw=$(_jira_curl POST "/issueLink" "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_link_failed","detail":"%s","operation":"link_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"link_issues","from":"%s","to":"%s","type":"%s"}\n' \
    "$from_key" "$to_key" "$link_type"
}

# Workflow steps a transition may walk when no single transition reaches the
# status: a board's "To Do" is often two steps from "In Progress".
_JIRA_TRANSITION_MAX_HOPS=3

# _jira_status_category <project_key> <status_name>
# Prints the status category (new | indeterminate | done) of a status in the project, or nothing.
_jira_status_category() {
  _jira_curl GET "/project/${1}/statuses" 2>/dev/null | python3 -c "
import json, sys
name = sys.argv[1].lower()
for t in json.load(sys.stdin):
    for st in t.get('statuses', []):
        if st.get('name', '').lower() == name:
            print((st.get('statusCategory') or {}).get('key', '')); sys.exit(0)
" "$2" 2>/dev/null || printf ''
}

# tera_tracker_transition <issue_key> <transition_name>
# Moves the issue to the status named (or along the transition named). When no
# transition from the current status reaches it, walks at most
# _JIRA_TRANSITION_MAX_HOPS steps through statuses whose category lies between
# the current one and the target's, never through a done status to reach an
# open one. Already in that status: ok with "already": true.
tera_tracker_transition() {
  local issue_key="$1"
  local transition_name="$2"
  _jira_check_env "transition" || return 1

  tera_log "tracker.transition" "issue=$issue_key" "to=$transition_name" >&2

  local hop=0 visited="" target_category="" raw_transitions transition_id
  while :; do
    if ! raw_transitions=$(_jira_curl GET "/issue/${issue_key}/transitions" 2>&1); then
      local escaped; escaped=$(tera_json_escape "$raw_transitions")
      printf '{"ok":false,"reason":"jira_transitions_failed","detail":"%s","operation":"transition"}\n' "$escaped"
      return 1
    fi

    # A transition is named by the workflow ("Start work"); match that or the status it leads to.
    transition_id=$(printf '%s' "$raw_transitions" | python3 -c "
import sys, json
name = sys.argv[1].lower()
for t in json.load(sys.stdin).get('transitions', []):
    if name in (t['name'].lower(), ((t.get('to') or {}).get('name') or '').lower()):
        print(t['id']); sys.exit(0)
" "$transition_name" 2>/dev/null || printf '')

    if [ -n "$transition_id" ]; then
      local raw
      if ! raw=$(_jira_curl POST "/issue/${issue_key}/transitions" "$(printf '{"transition":{"id":"%s"}}' "$transition_id")" 2>&1); then
        local escaped; escaped=$(tera_json_escape "$raw")
        printf '{"ok":false,"reason":"jira_transition_failed","detail":"%s","operation":"transition"}\n' "$escaped"
        return 1
      fi
      printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s","hops":%s}\n' "$issue_key" "$(tera_json_escape "$transition_name")" "$((hop + 1))"
      return 0
    fi

    local issue_raw current current_category project
    issue_raw=$(_jira_curl GET "/issue/${issue_key}?fields=status,project" 2>/dev/null || printf '{}')
    current=$(printf '%s' "$issue_raw" | python3 -c "import json, sys; print(((json.load(sys.stdin).get('fields') or {}).get('status') or {}).get('name', ''))" 2>/dev/null || printf '')
    # Already in that status: nothing to move (the loop re-syncs status on every write-back).
    if [ -n "$current" ] && [ "$(printf '%s' "$current" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$transition_name" | tr '[:upper:]' '[:lower:]')" ]; then
      printf '{"ok":true,"operation":"transition","issue_key":"%s","to":"%s","already":true}\n' "$issue_key" "$(tera_json_escape "$current")"
      return 0
    fi
    if [ "$hop" -ge "$_JIRA_TRANSITION_MAX_HOPS" ]; then break; fi
    if [ -z "$target_category" ]; then
      project=$(printf '%s' "$issue_raw" | python3 -c "import json, sys; print(((json.load(sys.stdin).get('fields') or {}).get('project') or {}).get('key', ''))" 2>/dev/null || printf '')
      [ -n "$project" ] && target_category=$(_jira_status_category "$project" "$transition_name")
      [ -z "$target_category" ] && break
    fi
    visited="${visited}${current}"$'\n'
    current_category=$(printf '%s' "$issue_raw" | python3 -c "import json, sys; print(((((json.load(sys.stdin).get('fields') or {}).get('status') or {}).get('statusCategory')) or {}).get('key', ''))" 2>/dev/null || printf '')

    # One step closer: a transition into a status not yet visited whose category
    # lies between the current status's and the target's, the target's category first.
    transition_id=$(printf '%s' "$raw_transitions" | python3 -c "
import sys, json
rank = {'new': 0, 'indeterminate': 1, 'done': 2}
target, current, visited = rank.get(sys.argv[1]), rank.get(sys.argv[2]), {v.lower() for v in sys.argv[3].split('\n') if v}
data = json.load(sys.stdin).get('transitions', [])
best = None
for t in data:
    to = t.get('to') or {}
    k = rank.get((to.get('statusCategory') or {}).get('key'))
    if k is None or target is None or (to.get('name') or '').lower() in visited:
        continue
    low, high = (min(current, target), max(current, target)) if current is not None else (min(k, target), target)
    if not (low <= k <= high) or (k == 2 and target != 2):
        continue
    score = abs(target - k)
    if best is None or score < best[0]:
        best = (score, t['id'])
if best: print(best[1])
" "$target_category" "$current_category" "$visited" 2>/dev/null || printf '')
    [ -z "$transition_id" ] && break
    if ! _jira_curl POST "/issue/${issue_key}/transitions" "$(printf '{"transition":{"id":"%s"}}' "$transition_id")" >/dev/null 2>&1; then
      break
    fi
    hop=$((hop + 1))
  done

  printf '{"ok":false,"reason":"transition_not_found","name":"%s","hops":%s,"operation":"transition"}\n' "$(tera_json_escape "$transition_name")" "$hop"
  return 1
}

# tera_tracker_close_sprint <sprint_id>
tera_tracker_close_sprint() {
  local sprint_id="$1"
  _jira_check_env "close_sprint" || return 1

  tera_log "tracker.close_sprint" "sprint=$sprint_id" >&2

  local raw
  if ! raw=$(_jira_agile_curl POST "/sprint/${sprint_id}" '{"state":"closed"}' 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_close_sprint_failed","detail":"%s","operation":"close_sprint"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"close_sprint","sprint_id":"%s"}\n' "$sprint_id"
}

# tera_tracker_search_issues <project_key> <sprint_label> <ac_ref>
# Returns issues in the given sprint whose text contains ac_ref.
# Used for duplicate-bug detection before filing.
tera_tracker_search_issues() {
  local project_key="$1"
  local sprint_label="$2"
  local ac_ref="$3"
  _jira_check_env "search_issues" || return 1

  tera_log "tracker.search_issues" "project=$project_key" "sprint=$sprint_label" >&2

  local jql
  jql=$(python3 -c "
import json, sys
project, sprint, ref = sys.argv[1], sys.argv[2], sys.argv[3]
print('project = \"{}\" AND sprint = \"{}\" AND text ~ \"{}\" ORDER BY created DESC'.format(
    project, sprint, ref.replace('\"', '\\\\\"')))
" "$project_key" "$sprint_label" "$ac_ref")

  local body
  body=$(python3 -c "
import json, sys
print(json.dumps({'jql': sys.argv[1], 'maxResults': 50, 'fields': ['summary','status','description']}))
" "$jql")

  local raw
  if ! raw=$(_jira_curl POST "/issue/search" "$body" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"jira_search_failed","detail":"%s","operation":"search_issues"}\n' "$escaped"
    return 1
  fi

  printf '{"ok":true,"operation":"search_issues","project":"%s","sprint":"%s","issues":%s}\n' \
    "$project_key" "$sprint_label" \
    "$(printf '%s' "$raw" | python3 -c "import sys,json; d=json.load(sys.stdin); print(json.dumps(d.get('issues',[])))" 2>/dev/null || printf '[]')"
}

# tera_tracker_create_companion_test <story_key>
tera_tracker_create_companion_test() {
  local story_key="$1"
  _jira_check_env "create_companion_test" || return 1

  local project_key="${story_key%%-*}"
  local body_text="Companion test for $story_key"

  local out
  if ! out=$(tera_tracker_create_issue "$project_key" "test" "Test companion: $story_key" "$body_text"); then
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

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
