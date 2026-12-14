# Review adapter contract

Model reviewers are evidence, never the verdict (FR-REVIEW-01, ADR-060,
design.md §9.11). A reviewer's findings become one `review.findings`
evidence record; policy (`certify.review.block_at`) maps their severities
to a gate outcome. Anything a reviewer says about the change as a whole —
"approve", "LGTM", a score, a verdict — is discarded by the adapter and
never reaches evidence or the certifier.

## Functions (POSIX shell)

Every function sources `adapters/runtime/common.sh`, logs structured JSON
to stderr with `trace_id`, writes its result JSON to stdout, and exits 0.

```
tera_review_run   <target_path> <output_path>
```

`<target_path>` is the unit's worktree at the commit under review;
`TERA_REVIEW_BASE` names the base revision the change is reviewed against.
`<output_path>` receives the normalized report:

```json
{ "reviewer": "<name>", "findings": [ { "severity": "critical|high|medium|low", "path": "src/a.ts", "line": 12, "message": "...", "reviewer": "<name>" } ] }
```

## Output JSON

Success:
```json
{ "ok": true, "tool": "<reviewer>", "findings_count": 1, "severity_counts": { "critical": 0, "high": 1, "medium": 0, "low": 0 }, "output_path": "<path>" }
```

Reviewer output that is not findings: `{ "ok": false, "reason": "review_output_invalid", "tool": "<reviewer>" }`
Reviewer failed to run: `{ "ok": false, "reason": "review_failed", "tool": "<reviewer>" }`

## "Not configured" mode

`review=none`, or `command` with no `certify.review.command`, returns
`{ "ok": false, "reason": "not_configured", "operation": "run" }`.

## Implementations shipped

- `none` — returns `not_configured`.
- `command` — runs the reviewer program the trusted policy names in
  `certify.review.command` (passed as `TERA_REVIEW_COMMAND`) in the
  worktree. It prints JSON: an array of findings or `{ "reviewer"?,
  "findings": [...] }`. Severities `blocker`/`critical` → critical,
  `error`/`high`/`major` → high, `warning`/`medium`/`minor` → medium,
  `info`/`note`/`low`/`nit` → low; anything else is invalid output.
  Wraps any reviewer that can print findings (a Claude or Codex review
  prompt, CodeRabbit or Qodo CLIs) without terafactory claiming support
  for that product.
