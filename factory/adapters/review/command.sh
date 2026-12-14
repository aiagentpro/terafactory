#!/usr/bin/env bash
# review=command — runs the reviewer program the trusted policy names
# (certify.review.command, as TERA_REVIEW_COMMAND) and normalizes its
# findings. Any verdict the reviewer gives is dropped (FR-REVIEW-01).
# Implements tera_review_run from adapters/review/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

tera_review_run() {
  local target_path="$1"
  local output_path="$2"

  if [ -z "${TERA_REVIEW_COMMAND:-}" ]; then
    printf '{"ok":false,"reason":"not_configured","operation":"run"}\n'
    return 0
  fi
  tera_log "review.run.start" "target=$target_path" >&2

  local raw
  raw="$(mktemp)"
  # shellcheck disable=SC2064 # the temp path is fixed when the trap is set, on purpose
  trap "rm -f '$raw'" RETURN
  if ! (cd "$target_path" && bash -c "$TERA_REVIEW_COMMAND") >"$raw" 2>/dev/null; then
    printf '{"ok":false,"reason":"review_failed","tool":"command"}\n'
    return 0
  fi

  python3 - "$raw" "$output_path" <<'PY'
import json, sys
raw_path, out_path = sys.argv[1], sys.argv[2]
LEVEL = {"blocker": "critical", "critical": "critical", "error": "high", "high": "high", "major": "high",
         "warning": "medium", "medium": "medium", "minor": "medium", "info": "low", "note": "low", "low": "low", "nit": "low"}
def invalid(tool):
    print(json.dumps({"ok": False, "reason": "review_output_invalid", "tool": tool}))
    sys.exit(0)
try:
    doc = json.load(open(raw_path))
except Exception:
    invalid("command")
reviewer = "command"
if isinstance(doc, dict):
    if isinstance(doc.get("reviewer"), str) and doc["reviewer"].strip():
        reviewer = doc["reviewer"].strip()[:64]
    items = doc.get("findings")
else:
    items = doc
if not isinstance(items, list):
    invalid(reviewer)
findings = []
for f in items:
    if not isinstance(f, dict) or not isinstance(f.get("message"), str):
        invalid(reviewer)
    level = LEVEL.get(str(f.get("severity", "")).lower())
    if level is None:
        invalid(reviewer)
    line = f.get("line")
    findings.append({"severity": level, "path": str(f.get("path", "")), "line": line if isinstance(line, int) else None,
                     "message": f["message"][:500], "reviewer": reviewer})
# Only findings are kept: a verdict, an approval or a score is not evidence (ADR-060).
json.dump({"reviewer": reviewer, "findings": findings}, open(out_path, "w"))
counts = {k: sum(1 for f in findings if f["severity"] == k) for k in ("critical", "high", "medium", "low")}
print(json.dumps({"ok": True, "tool": reviewer, "findings_count": len(findings), "severity_counts": counts, "output_path": out_path}))
PY
  tera_log "review.run.done" >&2
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
