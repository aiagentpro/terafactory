#!/usr/bin/env bash
# test=schemathesis — contract tests via Schemathesis 4 (`schemathesis run --url`).
# Implements tera_test_contract_run from adapters/test/CONTRACT.md.
#
# Schemathesis exits 1 both when operations fail and when the API cannot be
# reached, and 2 when the spec does not load, so the outcome is read from its
# JUnit report: a failure is an operation the API got wrong, an error is a run
# that could not test it.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

_nc() { printf '{"ok":false,"reason":"not_configured","operation":"%s"}\n' "$1"; }

# Lines of the run's own output kept when it could not decide, enough to say why.
_ST_TAIL_LINES=20
# Schemathesis's exit status when the spec could not be loaded.
_ST_SPEC_UNLOADED=2

tera_test_e2e_run() { _nc "e2e_run"; }

tera_test_contract_run() {
  local spec_path="$1"
  local base_url="$2"
  local output_path="$3"

  tera_log "test.contract_run.start" "spec=$spec_path" "base_url=$base_url" "output=$output_path" >&2

  local runner=()
  if command -v schemathesis >/dev/null 2>&1; then
    runner=(schemathesis)
  elif python3 -m schemathesis --version >/dev/null 2>&1; then
    runner=(python3 -m schemathesis)
  else
    printf '{"ok":false,"reason":"tool_not_installed","tool":"schemathesis","install":"pip install schemathesis"}\n'
    return 0
  fi

  mkdir -p "$(dirname "$output_path")"
  rm -f "$output_path"
  local log status=0
  log="$(mktemp)"
  # shellcheck disable=SC2064 # the log's path is fixed now, so the trap removes this run's own file.
  trap "rm -f '$log'" RETURN
  # Test failures are the result, not the adapter's failure: the status is read with the report below.
  "${runner[@]}" run "$spec_path" --url "$base_url" --checks all \
    --report junit --report-junit-path "$output_path" >"$log" 2>&1 || status=$?

  # One JSON line: the result, or why there is none; the run's own words are kept only when it could not decide.
  python3 -I - "$output_path" "$status" "$_ST_SPEC_UNLOADED" "$_ST_TAIL_LINES" "$log" <<'PY'
import json, re, sys
import xml.etree.ElementTree as ET

report, status, unloaded, tail_lines, log = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
SECRET = re.compile(r"(?i)(authorization|token|api[_-]?key|password|secret)([\"'=:\s]+)(?:(?:bearer|basic|token)\s+)?\S+|(bearer)(\s+)\S+")

def tail():
    try:
        lines = open(log, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        return ""
    return SECRET.sub(lambda m: f"{m.group(1) or m.group(3)}{m.group(2) or m.group(4)}***", "\n".join(lines[-tail_lines:]))

def refuse(reason):
    print(json.dumps({"ok": False, "reason": reason, "tool": "schemathesis", "exit_code": status, "detail": tail()}))
    sys.exit(0)

if status == unloaded:
    refuse("spec_invalid")
try:
    root = ET.parse(report).getroot()
except (OSError, ET.ParseError):
    refuse("run_failed")
cases = root.iter("testcase")
failed, errored, passed, failing = 0, 0, 0, []
for case in cases:
    if case.find("failure") is not None:
        failed += 1
        failing.append(case.get("name", "?"))
    elif case.find("error") is not None:
        errored += 1
    elif case.find("skipped") is None:
        passed += 1
if failed == 0 and errored > 0:
    refuse("service_unreachable" if "Network Error" in open(log, encoding="utf-8", errors="replace").read() else "run_failed")
if failed == 0 and passed == 0:
    refuse("spec_invalid" if status != 0 else "run_failed")
print(json.dumps({"ok": True, "tool": "schemathesis", "passed": passed, "failed": failed, "errored": errored, "failing": failing[:20], "output_path": report}))
PY
  tera_log "test.contract_run.done" "exit=$status" >&2
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
