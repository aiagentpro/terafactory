#!/usr/bin/env bash
# Fake git adapter for ci-ingest.test.ts and label.test.ts (W2-CERT-004/009).
# Serves the check runs in $FAKE_CHECK_RUNS_JSON and logs from
# $FAKE_LOG_DIR/<id>.log; records publish calls to $FAKE_PUBLISH_DIR.
# Not a shipped adapter; no network.
set -euo pipefail

tera_git_commit_check_runs() {
  local sha="$1"
  if [ "${FAKE_CHECKS_FAIL:-}" = "1" ]; then
    printf '{"ok":false,"reason":"gh_check_runs_failed","operation":"commit_check_runs"}\n'
    return 1
  fi
  printf '{"ok":true,"operation":"commit_check_runs","commit":"%s","check_runs":%s}\n' "$sha" "$(cat "$FAKE_CHECK_RUNS_JSON")"
}

tera_git_check_run_log() {
  local id="$1" output_path="$2" failure_path="${3:-}"
  if [ "${FAKE_LOG_FAIL:-}" = "1" ]; then
    printf '{"ok":false,"reason":"gh_log_failed","operation":"check_run_log"}\n'
    return 1
  fi
  if [ -f "${FAKE_LOG_DIR}/${id}.log" ]; then
    cp "${FAKE_LOG_DIR}/${id}.log" "$output_path"
    local failure=false
    if [ -n "$failure_path" ] && [ -f "${FAKE_LOG_DIR}/${id}.failure" ]; then cp "${FAKE_LOG_DIR}/${id}.failure" "$failure_path"; failure=true; fi
    printf '{"ok":true,"operation":"check_run_log","check_run_id":%s,"available":true,"failure":%s}\n' "$id" "$failure"
  else
    printf '{"ok":true,"operation":"check_run_log","check_run_id":%s,"available":false}\n' "$id"
  fi
}

tera_git_run_artifact() {
  local details_url="$1" name="$2" output_dir="$3"
  # FAKE_ARTIFACT_FAILS=<n>: the first n downloads fail, as a host does for a moment; calls are counted in $FAKE_ARTIFACT_COUNT.
  if [ -n "${FAKE_ARTIFACT_COUNT:-}" ]; then
    local calls; calls=$(( $(cat "$FAKE_ARTIFACT_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$calls" > "$FAKE_ARTIFACT_COUNT"
    if [ "$calls" -le "${FAKE_ARTIFACT_FAILS:-0}" ]; then
      printf '{"ok":false,"reason":"gh_run_download_failed","detail":"error downloading artifact: HTTP 503 token=ghs_STUBSTUBSTUBSTUBSTUBSTUBSTUBSTUBSTUB","operation":"run_artifact"}\n'
      return 1
    fi
  fi
  if [ -d "${FAKE_ARTIFACT_DIR:-/nonexistent}/${name}" ]; then
    cp -R "${FAKE_ARTIFACT_DIR}/${name}/." "$output_dir"
    printf '{"ok":true,"operation":"run_artifact","available":true}\n'
  else
    printf '{"ok":true,"operation":"run_artifact","available":false}\n'
  fi
}

tera_git_check_run_publish() {
  local sha="$1" name="$2" conclusion="$3" summary_path="$4" details_url="$5"
  if [ "${FAKE_PUBLISH_FAIL:-}" = "1" ]; then
    printf '{"ok":false,"reason":"gh_check_run_publish_failed","operation":"check_run_publish"}\n'
    return 1
  fi
  printf '%s\n%s\n%s\n%s\n' "$sha" "$name" "$conclusion" "$details_url" > "${FAKE_PUBLISH_DIR}/args"
  cp "$summary_path" "${FAKE_PUBLISH_DIR}/summary.md"
  printf '{"ok":true,"operation":"check_run_publish","kind":"%s","check_run_id":7,"html_url":"https://git.example/runs/7"}\n' "${FAKE_PUBLISH_KIND:-check_run}"
}

fn="$1"; shift; "$fn" "$@"
