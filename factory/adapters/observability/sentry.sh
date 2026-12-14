#!/usr/bin/env bash
# observability=sentry — wraps the Sentry REST API via curl.
#
# Required env vars:
#   SENTRY_AUTH_TOKEN  — Sentry auth token (never logged)
#   SENTRY_ORG         — Sentry organization slug
#   SENTRY_PROJECT     — Sentry project slug
#
# See adapters/observability/CONTRACT.md for the full function contract.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _SENTRY_API="https://sentry.io/api/0"

_sentry_check_env() {
  local op="$1"
  for var in SENTRY_AUTH_TOKEN SENTRY_ORG SENTRY_PROJECT; do
    if [ -z "${!var:-}" ]; then
      printf '{"ok":false,"reason":"env_not_set","var":"%s","operation":"%s"}\n' "$var" "$op"
      return 1
    fi
  done
  return 0
}

# _sentry_curl <method> <path> [body_json]
_sentry_curl() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  local url="${_SENTRY_API}${path}"

  local curl_args=(
    --silent --show-error
    --request "$method"
    --header "Authorization: Bearer ${SENTRY_AUTH_TOKEN}"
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

# _sentry_iso_to_epoch <iso_timestamp>
# Convert ISO 8601 timestamp to Unix epoch using Python (portable).
_sentry_iso_to_epoch() {
  python3 -c "
import sys
from datetime import datetime, timezone
ts = sys.argv[1]
# Support both Z and +00:00 suffixes.
ts = ts.replace('Z', '+00:00')
dt = datetime.fromisoformat(ts)
print(int(dt.timestamp()))
" "$1"
}

# tera_obs_error_rate <from_iso> <to_iso>
# Returns {"ok":true,"error_rate":N,"period":"<from> to <to>"}
tera_obs_error_rate() {
  local from_iso="$1"
  local to_iso="$2"
  _sentry_check_env "error_rate" || return 1

  tera_log "obs.error_rate" "from=$from_iso" "to=$to_iso" >&2

  # Sentry Stats API v2: aggregate event counts by outcome=error
  local raw
  if ! raw=$(_sentry_curl GET \
      "/organizations/${SENTRY_ORG}/stats_v2/?project=${SENTRY_PROJECT}&field=sum(quantity)&outcome=error&groupBy=outcome&start=${from_iso}&end=${to_iso}&interval=1h" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"sentry_api_failed","detail":"%s","operation":"error_rate"}\n' "$escaped"
    return 1
  fi

  local error_count total_count error_rate
  error_count=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
groups = data.get('groups', [])
total = 0
for g in groups:
    total += sum(g.get('series', {}).get('sum(quantity)', [0]))
print(total)
" 2>/dev/null || printf '0')

  # Also fetch accepted to compute rate.
  local total_raw
  if ! total_raw=$(_sentry_curl GET \
      "/organizations/${SENTRY_ORG}/stats_v2/?project=${SENTRY_PROJECT}&field=sum(quantity)&outcome=accepted&groupBy=outcome&start=${from_iso}&end=${to_iso}&interval=1h" 2>&1); then
    total_count="0"
  else
    total_count=$(printf '%s' "$total_raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
groups = data.get('groups', [])
total = 0
for g in groups:
    total += sum(g.get('series', {}).get('sum(quantity)', [0]))
print(total)
" 2>/dev/null || printf '0')
  fi

  error_rate=$(python3 -c "
import sys
errors, total = int(sys.argv[1]), int(sys.argv[2])
rate = errors / total if total > 0 else 0.0
print(f'{rate:.6f}')
" "$error_count" "$total_count")

  printf '{"ok":true,"operation":"error_rate","error_rate":%s,"error_count":%s,"total_count":%s,"period":"%s to %s"}\n' \
    "$error_rate" "$error_count" "$total_count" "$from_iso" "$to_iso"
}

# tera_obs_slo_status <slo_name>
# Queries Sentry for a monitor (cron/uptime) or alert rule named <slo_name>.
# Returns {"ok":true,"slo":N,"threshold":N}
tera_obs_slo_status() {
  local slo_name="$1"
  _sentry_check_env "slo_status" || return 1

  tera_log "obs.slo_status" "slo=$slo_name" >&2

  # Attempt to find a Sentry uptime monitor matching the SLO name.
  local raw
  if ! raw=$(_sentry_curl GET \
      "/projects/${SENTRY_ORG}/${SENTRY_PROJECT}/uptime/" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"sentry_slo_api_failed","detail":"%s","operation":"slo_status"}\n' "$escaped"
    return 1
  fi

  # Check if uptime monitors are configured for this SLO name; best-effort.
  local uptime_status
  uptime_status=$(printf '%s' "$raw" | python3 -c "
import sys, json
name = sys.argv[1]
try:
    data = json.load(sys.stdin)
    monitors = data if isinstance(data, list) else data.get('results', [])
    for m in monitors:
        if name.lower() in m.get('name', '').lower():
            print(m.get('status', ''))
            sys.exit(0)
except Exception:
    pass
print('')
" "$slo_name" 2>/dev/null || printf '')

  local slo_value threshold slo_ok
  # Derive SLO from error rate over the last 24 hours.
  local now_epoch
  now_epoch=$(python3 -c "import time; print(int(time.time()))")
  local day_ago_epoch=$(( now_epoch - 86400 ))
  local from_iso to_iso
  from_iso=$(python3 -c "from datetime import datetime,timezone; print(datetime.fromtimestamp($day_ago_epoch,tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))")
  to_iso=$(python3 -c "from datetime import datetime,timezone; print(datetime.fromtimestamp($now_epoch,tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))")

  local error_rate_json
  error_rate_json=$(tera_obs_error_rate "$from_iso" "$to_iso" 2>/dev/null || printf '{"error_rate":0}')
  local error_rate
  error_rate=$(printf '%s' "$error_rate_json" | python3 -c \
    "import sys,json; print(json.load(sys.stdin).get('error_rate',0))" 2>/dev/null || printf '0')

  # SLO = 1 - error_rate as a percentage; default threshold 99.9%
  slo_value=$(python3 -c "
import sys
er = float(sys.argv[1])
print(f'{(1.0 - er) * 100:.4f}')
" "$error_rate")
  threshold="99.9"
  slo_ok=$(python3 -c "
import sys
slo = float(sys.argv[1])
threshold = float(sys.argv[2])
print('true' if slo >= threshold else 'false')
" "$slo_value" "$threshold")

  printf '{"ok":%s,"operation":"slo_status","slo_name":"%s","slo":%s,"threshold":%s,"uptime_status":"%s"}\n' \
    "$slo_ok" "$slo_name" "$slo_value" "$threshold" "${uptime_status:-unknown}"
}

# tera_obs_recent_incidents <hours>
# Returns a JSON array of recent issues from Sentry in the given window.
tera_obs_recent_incidents() {
  local hours="$1"
  _sentry_check_env "recent_incidents" || return 1

  tera_log "obs.recent_incidents" "hours=$hours" >&2

  # Sentry "issues" endpoint with age filter.
  local raw
  if ! raw=$(_sentry_curl GET \
      "/projects/${SENTRY_ORG}/${SENTRY_PROJECT}/issues/?query=age%3A-${hours}h&limit=25&sort=date" 2>&1); then
    local escaped; escaped=$(tera_json_escape "$raw")
    printf '{"ok":false,"reason":"sentry_issues_failed","detail":"%s","operation":"recent_incidents"}\n' "$escaped"
    return 1
  fi

  local incidents
  incidents=$(printf '%s' "$raw" | python3 -c "
import sys, json
data = json.load(sys.stdin)
issues = data if isinstance(data, list) else []
result = []
for i in issues:
    result.append({
        'id': i.get('id',''),
        'title': i.get('title',''),
        'status': i.get('status',''),
        'level': i.get('level',''),
        'first_seen': i.get('firstSeen',''),
        'last_seen': i.get('lastSeen',''),
        'count': i.get('count',0)
    })
print(json.dumps(result))
" 2>/dev/null || printf '[]')

  printf '{"ok":true,"operation":"recent_incidents","hours":%s,"incidents":%s}\n' \
    "$hours" "$incidents"
}

# tera_observability_error_rate <env> <window>
# CONTRACT.md compat shim: <window> is ISO 8601 duration (PT15M, PT1H, P1D).
tera_observability_error_rate() {
  local _env="$1"
  local window="$2"
  _sentry_check_env "error_rate" || return 1

  # Convert ISO 8601 duration to seconds using Python.
  local seconds
  seconds=$(python3 -c "
import sys, re
w = sys.argv[1]
# Support PT<n>M, PT<n>H, P<n>D
m = re.match(r'P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?', w)
if not m:
    print(3600)
    sys.exit(0)
days = int(m.group(1) or 0)
hours = int(m.group(2) or 0)
minutes = int(m.group(3) or 0)
secs = int(m.group(4) or 0)
print(days*86400 + hours*3600 + minutes*60 + secs)
" "$window" 2>/dev/null || printf '3600')

  local now_epoch
  now_epoch=$(python3 -c "import time; print(int(time.time()))")
  local from_epoch=$(( now_epoch - seconds ))
  local from_iso to_iso
  from_iso=$(python3 -c "from datetime import datetime,timezone; print(datetime.fromtimestamp($from_epoch,tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))")
  to_iso=$(python3 -c "from datetime import datetime,timezone; print(datetime.fromtimestamp($now_epoch,tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))")

  tera_obs_error_rate "$from_iso" "$to_iso"
}

# tera_observability_latency_p95 <env> <window>
# Sentry does not natively track latency; returns not_supported.
tera_observability_latency_p95() {
  printf '{"ok":false,"reason":"not_supported","operation":"latency_p95","detail":"Sentry does not expose p95 latency via API"}\n'
}

# tera_observability_alarm_count <env> <window>
tera_observability_alarm_count() {
  local _env="$1"
  local window="$2"
  _sentry_check_env "alarm_count" || return 1

  # Map window to hours for recent_incidents.
  local hours
  hours=$(python3 -c "
import sys, re
w = sys.argv[1]
m = re.match(r'P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?', w)
if not m:
    print(1)
    sys.exit(0)
days = int(m.group(1) or 0)
hours = int(m.group(2) or 0)
print(max(1, days*24 + hours))
" "$window" 2>/dev/null || printf '1')

  local incidents_json
  incidents_json=$(tera_obs_recent_incidents "$hours" 2>/dev/null || printf '{"incidents":[]}')

  local count
  count=$(printf '%s' "$incidents_json" | python3 -c \
    "import sys,json; d=json.load(sys.stdin); print(len(d.get('incidents',[])))" 2>/dev/null || printf '0')

  printf '{"ok":true,"operation":"alarm_count","window":"%s","count":%s}\n' "$window" "$count"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift
  "$fn" "$@"
fi
