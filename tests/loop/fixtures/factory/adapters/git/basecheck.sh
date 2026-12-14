#!/usr/bin/env bash
# Fake git adapter for ci-baseline.test.ts: check runs per commit
# from $FAKE_RUNS_BY_SHA ({"<sha>": [runs]}) and the pull request merged as a
# commit from $FAKE_PULL_BY_SHA ({"<sha>": {head_sha, head_tree}}); a run's job
# steps from $FAKE_STEPS_BY_ID and its job log from $FAKE_LOG_BY_ID. No network.
set -euo pipefail

tera_git_commit_check_runs() {
  FAKE_SHA="$1" python3 -c '
import json, os
runs = json.loads(os.environ.get("FAKE_RUNS_BY_SHA", "{}")).get(os.environ["FAKE_SHA"], [])
print(json.dumps({"ok": True, "operation": "commit_check_runs", "commit": os.environ["FAKE_SHA"], "check_runs": runs}))'
}

tera_git_commit_pull_head() {
  FAKE_SHA="$1" python3 -c '
import json, os
pull = json.loads(os.environ.get("FAKE_PULL_BY_SHA", "{}")).get(os.environ["FAKE_SHA"])
print(json.dumps({"ok": True, "operation": "commit_pull_head", "found": False} if pull is None else {"ok": True, "operation": "commit_pull_head", "found": True, "pr_number": 2, **pull}))'
}

tera_git_job_steps() {
  FAKE_ID="$1" python3 -c '
import json, os
steps = json.loads(os.environ.get("FAKE_STEPS_BY_ID", "{}")).get(os.environ["FAKE_ID"])
print(json.dumps({"ok": False, "reason": "gh_job_failed"} if steps is None else {"ok": True, "operation": "job_steps", "steps": steps}))'
}

tera_git_check_run_log() {
  FAKE_ID="$1" FAKE_OUT="$2" python3 -c '
import json, os
log = json.loads(os.environ.get("FAKE_LOG_BY_ID", "{}")).get(os.environ["FAKE_ID"])
if log is not None:
    open(os.environ["FAKE_OUT"], "w").write(log)
print(json.dumps({"ok": True, "operation": "check_run_log", "available": log is not None}))'
}

fn="$1"; shift; "$fn" "$@"
