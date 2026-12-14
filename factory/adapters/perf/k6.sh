#!/usr/bin/env bash
# perf=k6 — smoke run via k6.
# Implements tera_perf_smoke_run from adapters/perf/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

tera_perf_smoke_run() {
  local script_path="$1"
  local output_path="$2"

  tera_log "perf.smoke_run.start" "script=$script_path" "output=$output_path" >&2

  if ! command -v k6 >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"tool_not_installed","tool":"k6","install":"brew install k6"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"

  # Run; don't fail the adapter on threshold failures — callers read results.
  k6 run --out "json=$output_path" "$script_path" 2>/dev/null || true

  local p95_ms error_rate vus duration_s
  p95_ms=0; error_rate=0; vus=0; duration_s=0

  if [ -f "$output_path" ]; then
    p95_ms=$(python3 -c "
import sys, json
try:
    lines = open(sys.argv[1]).readlines()
    for line in reversed(lines):
        try:
            obj = json.loads(line)
            if obj.get('type') == 'Point' and obj.get('metric') == 'http_req_duration':
                tags = obj.get('data', {}).get('tags', {})
                if tags.get('percentile') == 'p(95)':
                    print(obj['data']['value'])
                    sys.exit(0)
        except Exception:
            continue
    # Fallback: compute p95 from all duration samples.
    vals = []
    for line in open(sys.argv[1]).readlines():
        try:
            obj = json.loads(line)
            if obj.get('type') == 'Point' and obj.get('metric') == 'http_req_duration':
                vals.append(obj['data']['value'])
        except Exception:
            continue
    if vals:
        vals.sort()
        idx = int(len(vals) * 0.95)
        print(vals[min(idx, len(vals)-1)])
    else:
        print(0)
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')

    error_rate=$(python3 -c "
import sys, json
try:
    total = 0; errors = 0
    for line in open(sys.argv[1]).readlines():
        try:
            obj = json.loads(line)
            if obj.get('type') == 'Point' and obj.get('metric') == 'http_reqs':
                total += obj['data']['value']
            if obj.get('type') == 'Point' and obj.get('metric') == 'http_req_failed':
                errors += obj['data']['value']
        except Exception:
            continue
    rate = errors / total if total > 0 else 0.0
    print(f'{rate:.6f}')
except Exception:
    print('0.000000')
" "$output_path" 2>/dev/null || printf '0.000000')

    vus=$(python3 -c "
import sys, json
try:
    max_vus = 0
    for line in open(sys.argv[1]).readlines():
        try:
            obj = json.loads(line)
            if obj.get('type') == 'Point' and obj.get('metric') == 'vus':
                val = int(obj['data']['value'])
                if val > max_vus:
                    max_vus = val
        except Exception:
            continue
    print(max_vus)
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')

    duration_s=$(python3 -c "
import sys, json
try:
    timestamps = []
    for line in open(sys.argv[1]).readlines():
        try:
            obj = json.loads(line)
            if obj.get('type') == 'Point':
                ts = obj.get('data', {}).get('time', '')
                if ts:
                    timestamps.append(ts)
        except Exception:
            continue
    if len(timestamps) >= 2:
        from datetime import datetime
        fmt = '%Y-%m-%dT%H:%M:%S.%f%z'
        def parse(ts):
            ts = ts.rstrip('Z') + '+00:00' if ts.endswith('Z') else ts
            try:
                return datetime.fromisoformat(ts)
            except Exception:
                return None
        parsed = [p for p in (parse(t) for t in timestamps) if p]
        if parsed:
            diff = (max(parsed) - min(parsed)).total_seconds()
            print(int(diff))
        else:
            print(0)
    else:
        print(0)
except Exception:
    print(0)
" "$output_path" 2>/dev/null || printf '0')
  fi

  tera_log "perf.smoke_run.done" "p95_ms=$p95_ms" "error_rate=$error_rate" >&2

  printf '{"ok":true,"tool":"k6","p95_ms":%s,"error_rate":%s,"vus":%s,"duration_s":%s,"output_path":"%s"}\n' \
    "$p95_ms" "$error_rate" "$vus" "$duration_s" "$output_path"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
