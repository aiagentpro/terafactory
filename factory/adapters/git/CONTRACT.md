# Git adapter contract

PR / branch operations against the git host (GitHub, GitLab, Bitbucket,
Gitea). Plain `git` commands stay direct; only host-specific operations
go through the adapter.


## Functions (POSIX shell)

```
tera_git_pr_create               <base> <head> <title> <body>
tera_git_pr_update_body          <pr> <body>
tera_git_pr_view                 <pr> <fields_csv>
tera_git_pr_checks               <pr> [head_sha]
tera_git_commit_check_runs       <commit_sha>
tera_git_commit_statuses         <commit_sha>
tera_git_check_run_log           <check_run_id> <output_path> [failure_path]
tera_git_check_run_annotations   <check_run_id>                 # ADR-097: the host's notes on a run, e.g. a job it never started
tera_git_run_failed_jobs         <run_id>
tera_git_pr_context              <number>
tera_git_issue_context           <number>
tera_git_job_steps               <job_id>                       # each step of an Actions job with its conclusion
tera_git_run_artifact            <details_url> <artifact_name> <output_dir>
tera_git_commit_pull_head        <commit_sha>
tera_git_check_run_publish       <commit_sha> <name> <conclusion> <summary_md_path> <details_url>
tera_git_pr_merge                <pr> <strategy> [--delete-branch] [--match-head-commit <sha>] [--auto]
tera_git_pr_close                <pr> <comment>                 # closed with why; the branch is kept
tera_git_pr_list                 <filter_csv>
tera_git_pr_list_for_branch      <branch>
tera_git_workflow_run            <workflow_id>
tera_git_branch_protection_get   <branch>
tera_git_branch_require_check    <branch> <check>                # <check> required before a merge; not_permitted, status_checks_off
tera_git_rebase                  --onto <base>
tera_git_branch_exists           <branch>
tera_git_branch_push             <branch> [--force-with-lease=<sha>]
tera_git_branch_list_with_pattern <prefix> [prefix2 ...]
tera_git_app_token                                              # a short-lived token for the App the server acts as
```

`tera_git_app_token` mints an installation token for the git host's App
(github: a GitHub App; GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and
GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH; GITHUB_API_URL for
GitHub Enterprise) and returns
`{"ok":true,"operation":"app_token","token","expires_at","app","account","repository_selection","permissions"}`.
The token is a secret: the caller registers it for redaction, keeps it in
memory and never logs it. Failures are typed: `not_configured`,
`app_key_invalid` (the key cannot sign), `app_revoked` (401),
`app_not_installed` (404), else `app_token_failed` with the status. `none`
returns `not_configured`.

`tera_git_branch_list_with_pattern` and `tera_git_branch_exists` use `git ls-remote`
rather than a host API and work on both `github` and `none` adapters without
host credentials. `tera_git_pr_list_for_branch` requires a host API; `none`
returns `not_configured` and the branch-hygiene checklist skips silently.

`tera_git_branch_exists` uses `git ls-remote` rather than a host API so it
works without host credentials. Returns `{"ok":true,"exists":true/false,"branch":"..."}`.
The `none` adapter delegates to the same git command and never returns
`not_configured` for this operation.

`tera_git_pr_create` returns `{"ok":true,"operation":"pr_create","pr_number":N,"url":"..."}`
(github: read from the PR URL `gh pr create` prints; it has no `--json`).
`tera_git_pr_update_body` replaces the PR's description with `<body>` (the
loop's end-of-run report) and returns
`{"ok":true,"operation":"pr_update_body","pr_number":N}` (github: `gh pr edit --body`).
`tera_git_pr_checks` returns `{"ok":true,"operation":"pr_checks","pr_number":N,"checks":[{"name","state","link"}]}`
with `state` one of `pass | fail | pending | skipping | cancelled` (github: `gh`'s `bucket`,
`cancel` reported as `cancelled`) and, where the host says it, the `workflow` that ran the
check. A cancelled run is never a failure of the change (ADR-097). A PR whose checks have not registered yet
reports `checks: []`, and checks still pending or failing are reported, not
treated as an adapter failure. With `<head_sha>` (the commit just pushed), a
PR that does not yet show that commit as its head reports `checks: []` and
`"stale":true`: its checks are the previous head's, never the pushed
commit's.

`tera_git_commit_check_runs` returns every check run the host holds for one
commit, as reported: `{"ok":true,"operation":"commit_check_runs","commit":"<sha>","check_runs":[{"id","name","head_sha","status","conclusion","started_at","completed_at","details_url","html_url","app","output":{"title","summary","text"}}]}`.
`status` is the host's (`queued | in_progress | completed`); `conclusion` is the
host's raw value (`success | failure | neutral | cancelled | skipped | timed_out |
action_required | stale | startup_failure | null`) — mapping to the gate outcome
vocabulary is the CI ingester's job (design.md §9.2), never the adapter's.
`tera_git_commit_statuses` returns the newest status each context reported
for one commit, as the host's combined status holds them, which is how CI outside
the host's checks (Jenkins, CircleCI, Azure DevOps) reports: `{"ok":true,
"operation":"commit_statuses","commit":"<sha>","statuses":[{"context","state",
"description","target_url","updated_at"}]}`, `state` the host's (`success |
failure | error | pending`). Setup reads them beside the check runs;
certification reads check runs alone.
`tera_git_pr_context` returns `{"ok":true,"operation":"pr_context","number","title",
"body","state","merged","head_sha","failed_checks":[{"id","name","conclusion",
"html_url"}]}` and `tera_git_issue_context` `{"ok":true,"operation":"issue_context",
"number","title","body","state","labels":[...],"comments":[{"author","body"}]}`
(the last five comments), so a ticket that links either is read.
`tera_git_run_failed_jobs` returns the jobs of one Actions workflow run that did
not succeed, `{"ok":true,"operation":"run_failed_jobs","run_id":N,"jobs":[{"id",
"name","conclusion","html_url"}]}`; a job's `id` is its check run's id.
`tera_git_check_run_log` writes the run's log to `<output_path>` and returns
`{"ok":true,"operation":"check_run_log","check_run_id":N,"available":true|false,"failure":true|false}`;
`available:false` (the host serves no log for that run) writes nothing. With
`<failure_path>`, the output of the step that failed is also written there and
`failure` is `true`; `false` when the log does not show which step failed
. A job's log ends with its own teardown, so its tail is not the failure.
`tera_git_check_run_annotations` returns the host's notes on a check run,
`{"ok":true,"operation":"check_run_annotations","check_run_id":N,"annotations":[{"level","message"}]}`:
where a failed run has no log, they say why, e.g. a job the host never started
for the account's billing or spending limit (ADR-097).
`tera_git_run_artifact` downloads the named artifact of the CI run a check
run belongs to (identified by the check run's `details_url`) into
`<output_dir>` and returns `{"ok":true,"operation":"run_artifact","available":true|false}`;
`available:false` (not a CI run, or the run uploaded no such artifact)
writes nothing. A CI job's per-test report reaches certification this way
(ADR-066 D7).
`tera_git_commit_pull_head` names the pull request merged as `<commit_sha>`
(its merge commit) and the head it merged:
`{"ok":true,"operation":"commit_pull_head","found":true,"pr_number":N,"head_sha":"<sha>","head_tree":"<sha>"}`,
or `found:false`. A merge commit has no CI run of its own; the merged head,
when its tree is the base's, is the same code, so its check runs stand for
the base's (ADR-066 D8).
`tera_git_check_run_publish` creates a completed check run (GitHub) or the
equivalent commit status (other hosts) on `<commit_sha>`, titled by the first
line of the markdown in `<summary_md_path>`; `<details_url>` may be empty.
Returns `{"ok":true,"operation":"check_run_publish","kind":"check_run"|"commit_status","check_run_id":N,"html_url":"..."}`.
On GitHub only an App token (e.g. Actions' `GITHUB_TOKEN`) may create check
runs; with a personal token the adapter falls back to a commit status whose
context is `<name>` (`kind: "commit_status"`).
The certifier only ever sends `success` or `failure` — never `neutral` or
`skipped`, which satisfy required checks (design.md §9.8).

`<strategy>` ∈ `merge | squash | rebase`.

Merge-queue options (additive, design.md §11.5, FR-EXEC-05):
`tera_git_branch_push --force-with-lease=<sha>` overwrites the remote
branch only if it still points at `<sha>` (the orchestrator publishing its
own rebased unit branch — never a blind force push, never the agent).
`tera_git_pr_merge --match-head-commit <sha>` makes the host refuse the
merge unless the PR head is exactly the certified `<sha>`; `--auto`
enqueues into the host's merge queue and returns `"enqueued":true`. A
completed merge may return `"merge_commit"` (the sha that landed).
`<fields_csv>` is comma-separated: `number,state,title,checks,...`.

Output: stdout JSON validating against
`schema/adapters/git/<function>.schema.yaml`. CI golden tests verify.

## "Not configured" mode

Returns `{ "ok": false, "reason": "not_configured", "operation": "<name>" }`.

## v1 implementations

- `none` — host operations return `not_configured`; callers treat this as a skip. `tera_git_branch_exists`, `tera_git_branch_push` (no-op) and `tera_git_rebase` (a real local rebase, so the account-free merge queue certifies an honest subject) are local. Use when no git host is configured (demo or CI environments without API credentials).
- `github` — wraps `gh` CLI. Real impl in phase 12.
