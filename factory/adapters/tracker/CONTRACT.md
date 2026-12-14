# Tracker adapter contract

Workflows interact with project trackers (Jira, Linear, GitHub Issues,
none) only through this contract. Adding a new tracker = implementing
all functions below; tests in `tests/adapters/tracker/golden.test.ts`
must pass against the new impl unchanged.


## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout — **not** prose.
- Exits 0 on success, non-zero on failure (engine handles retry / HALT).
- Reads secrets only from env vars named in `agentic.config.yaml`.

```
tera_tracker_list_sprints      <project_key> <state>
tera_tracker_get_sprint_issues <sprint_id>
tera_tracker_list_assigned     <assignee> [project_key]
tera_tracker_list_available    <project_key> <states_csv> <exclude_assignee>
tera_tracker_assign            <issue_key> <assignee>
tera_tracker_unassign          <issue_key> [assignee]         # a ticket given back is no longer the factory's
tera_tracker_upsert_status     <issue_key> <body>
tera_tracker_get_issue         <issue_key>
tera_tracker_update_issue      <issue_key> <field> <value>
tera_tracker_add_comment       <issue_key> <comment_body>
tera_tracker_list_comments     <issue_key>                    # replies to the builder's questions
tera_tracker_attach_artifact   <issue_key> <local_path> <kind>
tera_tracker_create_issue      <project_key> <type> <summary> <description> [parent_key]
tera_tracker_link_issues       <from_key> <to_key> <link_type>
tera_tracker_transition        <issue_key> <transition_name>
tera_tracker_close_sprint      <sprint_id>
tera_tracker_search_issues     <project_key> <sprint_label> <ac_ref>
tera_tracker_create_companion_test  <story_key>
tera_tracker_discover          [project_key]
```

`<state>` ∈ `active | future | closed | all`.
`<kind>` ∈ `plan | report | other` (used to namespace artifacts when the
tracker stores them).
`[parent_key]` on create_issue is the ticket the new one comes from. When the
tracker cannot nest the new issue under it (on Jira a story cannot hold
stories), the adapter creates it under that ticket's own parent (its epic)
and links it to the ticket with `relates_to`; an epic-level parent is kept.
A failure is `{"ok":false,...}` with the tracker's reason, however many
lines it has.
`<link_type>` ∈ `relates_to | blocks | depends_on | tested_by`.
`blocks`: from blocks to; `depends_on`: from is blocked by to (the tracker
reports it in the issue's `blocked_by`); `tested_by`: from is the test of
to, through the tracker's own test link type, or `{"ok":false,"reason":
"link_type_unavailable"}` when it has none. Any other value is
`{"ok":false,"reason":"usage_error"}` (exit 2) and nothing is sent.

## Floor intake: `tera_tracker_list_available` and `tera_tracker_assign`

`list_available` returns the open tickets in `<states_csv>` (the
`WORKFLOW.md` `tracker.backlog_states`) that `<exclude_assignee>` does not
hold, in the normalized issue shape; output validates against
`factory/schema/contracts/tracker-available.schema.yaml`. It is what the
floor's Backlog offers. Jira: JQL on the project, the statuses and
an empty-or-other assignee, excluding epics; Linear: state name in the list
and no assignee; GitHub: open issues without the `terafactory` label, a
person's assigned issue among them (ADR-100; `<states_csv>` is not used —
issues have no workflow states). `assign` gives the ticket to
`<assignee>` (Jira account id, Linear email or name) and
answers `{"ok":true,"operation":"assign","issue_key","assignee"}`; the floor's
drag-and-drop intake calls it. `none` returns `not_configured` for
both: the floor moves `kanban.md` cards itself.
GitHub takes no account (ADR-100): GitHub assigns issues only to people, so
the factory's mark is the `terafactory` label. `list_assigned` lists the open
issues carrying it (answering `"assignee":"label:terafactory"`, and every
assignee as a person), `list_available` the open issues without it, `assign`
adds it, creating the label when the repository has none, and `unassign`
removes it; the account arguments are not used.
`tests/adapters/tracker-intake-contract.test.ts` is the contract suite.
An adapter reads the whole waiting list, not only the first page the provider
answers (Jira: `nextPageToken`, ten pages of a hundred); when the
tracker held more than it read, the answer carries `"truncated": true`, which
the floor says. Tickets are listed oldest first, so reading only the first page
hides the newest.

Each issue may carry `type` (`kind`: story, bug, task, subtask or epic, with
the tracker's own `name`), `epic` (the container it belongs to) and `sprint`
(`active | future | closed`), so the floor can group and filter the backlog
. Jira: `issuetype`, an epic-level `parent`, and the sprint custom
field found by its schema type through `/field` (its id differs per site and
is never assumed; a failed lookup lists without sprints). Linear: a Bug label
marks a defect, a sub-issue is a subtask, the project is the epic, the cycle
the sprint by its dates. GitHub: a bug label marks a defect, the milestone is
the sprint, closed once past due; GitHub has no epics.

## Connecting: `tera_tracker_discover`

What the credentials can see, so connecting a tracker asks only for what
cannot be looked up: the account the token belongs to (the
assignee the factory works as), the projects it can browse, and, for
`[project_key]` or the only project, each status with its category
(`new | indeterminate | done`). Output validates against
`factory/schema/contracts/tracker-discover.schema.yaml`; refused credentials
answer `{"ok":false,"reason":"login_refused"}`. Jira: `/myself`,
`/project/search`, `/project/<key>/statuses`. Linear, GitHub and `none`
return `not_configured`. `tests/adapters/tracker-discover.test.ts` is the
contract suite.

## Intake: `tera_tracker_list_assigned`

The open tickets assigned to `<assignee>` — terafactory's tracker account,
`agentic.config.yaml` `factory.assignee`; on GitHub the open issues labelled
`terafactory` (ADR-100) — normalized so the loop never
reads provider payloads (FR-INTAKE-02, design.md §7.2). Output validates
against `factory/schema/contracts/tracker-assigned.schema.yaml`: each issue
has `key`, `title`, `description` (plain text or null), `state`, `labels`,
`url`, `priority` (lower sorts first, or null), `updated_at`,
`blocked_by` (keys of blocking tickets), and, additively, `blocker_states`
(each blocker's tracker status where the tracker reports it, so a blocker
done outside the factory releases the ticket), `blocker_done` (the
blockers the tracker counts finished by their status category, whatever the
status is named: Jira's done category, Linear's completed and canceled types;
ADR-097), `reporter` (who
asked, as the tracker names them, or null) and `assignees` (people
assigned besides `<assignee>`); intake records both so the floor's
relationship grants have facts to read (W7-AUTH-005). With `[project_key]`
(the loop passes `project.tracker_key` for Jira and Linear) only that
project's tickets are listed: Jira adds `project = "<KEY>"` to the JQL,
Linear filters by team key, so one terafactory account shared by several
projects never takes in another project's tickets; the loop also drops any
key not of the form `<KEY>-N`. Jira: open status category, JQL
assignee (account id), "is blocked by" links; Linear: state type not
completed/canceled, `blocks` relations, priority 0 → null, reporter =
creator email; GitHub: open issues for the login, no native blockers,
reporter = author login, assignees = the other assignee logins. Jira's
reporter is the email address, else the account id. `none` returns `not_configured`
— the account-free intake path is `kanban.md`, which the loop reads
directly. `tests/adapters/tracker-contract.test.ts` is the contract suite;
`tests/integration/tracker-assigned.test.ts` repeats it against a real
tracker when credentials are supplied.

## Write-back: `tera_tracker_upsert_status`

terafactory keeps exactly one status comment per ticket (FR-INTAKE-03).
`<body>`'s first line is the marker (`terafactory status · <key>`); the
adapter edits the comment whose text starts with it, or creates it, and
returns `{ok, operation, issue_key, comment_id, created}`. The body —
factual lines plus a fenced JSON record validating against
`factory/schema/contracts/tracker-status.schema.yaml` — is rendered by
`cli/src/services/writeback.ts`; adapters never compose status text and
it never asks for approval. Jira converts it to ADF (the record as a code
block); `none` overwrites `.terafactory/artifacts/tracker/status/<key>.md`.

## Replies: `tera_tracker_list_comments` and `tera_tracker_add_comment`

`list_comments` returns the ticket's comments oldest first, each
`{ id, author, author_name, created_at, body }` with the body as plain
text, in `{ ok, schema_version: 1, operation: "list_comments", issue_key,
comments }`; output validates against
`factory/schema/contracts/tracker-comments.schema.yaml`. `author` is in the
form `factory.assignee` takes for the tracker (Jira account id, Linear
email, GitHub login), or null when the tracker names no person (an app, a
deleted account); `created_at` is ISO 8601 as the tracker reports it. When
the tracker held more than the adapter read, the answer carries
`"truncated": true`. A provider error is `{"ok":false,...}` with the
tracker's reason, never the comments read before it. The loop reads it for
each unit halted with the builder's questions and takes the first reply
after the question comment that the factory's own account did not write as
the answer (ADR-093). Jira: `/issue/<key>/comment?orderBy=created`
page by page (ten pages of a hundred), ADF flattened by the adapter's
`adf_text`; GitHub: `gh api --paginate repos/<repo>/issues/<n>/comments`;
Linear: the issue's `comments` (one page of 250); `none`: what `add_comment`
wrote.

`add_comment` answers `{"ok":true,"operation":"add_comment","issue_key",
"comment_id"}` and, additively, the comment's `created_at` and `author` as
`list_comments` names them, which the loop records (`intake.asked`) so a
reply can be told from what came before. GitHub posts through the REST API
(`gh api -X POST repos/<repo>/issues/<n>/comments`), which answers them;
`url` is kept. `none` takes an optional third argument, `[author]` (default
`terafactory`, the factory's own account), so a person's reply on an
account-free project is one call: `terafactory adapter tracker
tera_tracker_add_comment ASK-1 "A CSV download" sam`.
`tests/adapters/tracker-comments.test.ts` is the contract suite;
`tests/integration/tracker-replies.test.ts` repeats the reply against real
Jira when two accounts' credentials are supplied.

## `custom`

`tracker: custom` runs a project-owned `adapters/tracker/custom.sh`
committed in the consumer repository (the design §17.4 escape hatch). It
implements the same functions and passes the same contract suite.

## Output JSON schemas

Each function's stdout output validates against
`schema/adapters/tracker/<function>.schema.yaml`. CI golden tests
validate every output.

## "Not configured" mode

When the operation isn't supported (or `tracker=none`), the impl
returns:

```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

Callers (workflow phases) decide whether the missing operation is fatal
(HALT) or skippable, per the workflow's policy gates.

## Implementations shipped in v1

- `none` — writes "comments" to `.terafactory/artifacts/tracker/comments/`
  (each body as `<key>/<time>-<id>.md`, and the comments `list_comments`
  reads as `<key>.jsonl`) and
  "sprints" to `.terafactory/artifacts/sprints/` as YAML. Mostly returns
  `not_configured` for read operations except those backed by the local
  artifact directory. Used for the public demo.
- `jira` — wraps mcp-atlassian or REST. Real impl in phase 12 of
  the v1 implementation roadmap.

`linear`, `github-issues`, `custom` — v2 backlog.
