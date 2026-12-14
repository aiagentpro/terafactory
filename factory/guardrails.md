# Terafactory — Runtime guardrails

Status: v2.1 (2026-10-12; ADR-092). Supersedes v1.x, archived at
`docs/archive/guardrails-v1.md`. Consumed by the factory loop and by the
coding agent through `WORKFLOW.md`; not contributor documentation.
Normative references: `docs/terafactory-reset-prd.md` §7 and §9,
`docs/design.md` §3, §7, §11, §14.

## 1. Principle

Autonomy comes from typed gates and an enforced boundary, never from
approval prompts. Inside a sandbox the runner enforces, the sandbox and its
egress proxy are the boundary and the agent works at full strength; with no
sandbox, scoped per-call permissions are, and no agent's safety is switched
off (ADR-092).
The loop stops the line with a typed HALT; a human takes one of the typed
recovery actions; nothing is retried with nothing changed.

## 2. Operator inputs

Exactly three, plus typed recovery:

1. **What to build** — a ticket sent to terafactory (assigned to its
   account on Jira and Linear, labelled `terafactory` on GitHub, ADR-100),
   a brief, a spec path, or a policy-declared event.
2. **What policy to enforce** — `agentic.config.yaml` and the
   repository's `WORKFLOW.md`, read at dispatch; never a runtime flag.
3. **Stop now** — one unit or the whole line.

Recovery after a HALT is one of `resume`, `repair_environment`,
`correct_input`, `change_policy`, `supersede_revision`. A recovery whose
precondition is unmet is refused with `recovery_no_relevant_change`.
`change_policy`'s precondition is a changed factory policy, or a trusted
certification policy (the platform's settings version, or the policy ref)
other than the one the stopped attempt's evidence was produced under: a
check or required gate corrected since the stop counts.

An answer to the questions a builder stopped with (`ticket_not_buildable`
with a question, ADR-093) is input 1, the ticket's: it goes on
the ticket and takes `correct_input` itself, so the unit is planned again
with the answer in its prompt and nobody presses anything else. It is given
on the floor, or as a reply on the ticket: the first comment after the
question comment that the factory's own account did not write, read when
the loop polls; comments before the question, the factory's own
and a second reply are never taken. It is the
only way the agent asks a person anything, and the line never waits for it:
other units go on while the stopped one waits in Needs a person. Attempts
and budget keep accumulating across it.

## 3. HALT codes

Every HALT writes a hash-chained entry under
`.terafactory/runtime/halt-log/` with `failure_mode`, `trace_id`,
`run_id`, `unit_id`, `attempt_no`, `detail` (redacted) and
`recovery_actions`. CI checks that every code listed here validates
against the schema (`tests/contracts/vocabulary-error.test.ts`); a new
halt `failure_mode` is added to this file in the same change.

| Code | Raised when | Default recovery |
|---|---|---|
| `attempts_exhausted` | `max_attempts` reached without a merged PR. Only rounds the change was at fault for count: a round spent on hidden tests the inspector then corrected is given back (at most three per unit), and a unit whose only failures are the inspector's hidden tests is not stopped here but goes on to its pull request, where `not_certified` says what they found (ADR-097) | `correct_input` or `change_policy` |
| `unit_plan_invalid` | the last attempt of an oversized ticket wrote a unit plan that still fails validation (schema, placeholder, manual gate, unknown sibling, cycle) | `correct_input` |
| `ticket_not_buildable` | the agent has no way to proceed without a person and wrote `cannot-build.yaml` instead of a change: a `category` (`requirement_unclear`, `requirements_conflict`, `decision_needed`, `information_missing`, `access_needed`), every question, and what it looked at first (ADR-072 D4, ADR-093). The halt carries the question, the unit waits in Needs a person under its category and one comment puts the questions on the ticket; the answer takes `correct_input` itself (§2). A stop with no category from the vocabulary, no question or nothing looked at goes back to the agent once with why (`attempt.feedback` `stop_invalid`); written so again, or on the last attempt, it halts with its text and why it is malformed, and no question | `correct_input` |
| `no_change` | the last attempt completed without changing any file (the `none` agent, which does no work by design, is exempt) | `correct_input` |
| `no_progress` | an attempt after a failure changed no file, so the same checks would fail again (ADR-042: no rerun with nothing changed). When the failure was the inspection's, the builder's account went to the inspector first, which kept its proofs (a revision is checked against the same commit and the unit goes on); the detail holds the builder's account and whether the inspector reviewed. A failure that is only the inspector's hidden tests is never this stop: the unit goes on to its pull request (ADR-097) When the failure it met was the pull request's CI, the cause may be the git host's (a job it never started), so `repair_environment` re-checks the committed work as it stands (ADR-097) | `correct_input` or `change_policy` or `repair_environment` |
| `budget_exceeded` | token, currency or wall-clock ledger over policy | `change_policy` |
| `timeout` | an attempt exceeded `timeout_minutes` | `resume` |
| `forbidden_command` | the agent attempted a command, path or host outside the allowlist | `change_policy` or `correct_input` |
| `harness_unavailable` | the configured agent binary or protocol endpoint cannot start | `repair_environment` |
| `agent_limit` | the agent's own account hit a usage or plan limit (Codex `codexErrorInfo`, an ACP limit error, the provider's own words); halted on the first such attempt, never retried; with `factory.fallback` a usage limit hands the unit to the next ready agent instead, and it halts only when every agent named is at its limit | `resume` |
| `agent_signin` | the provider refused the agent's credential (an invalid, revoked or expired key; not signed in), builder or inspector; never taken for a usage limit, so the agent is not set aside and nothing is handed on: the halt names the agent and the provider's words, and Admins are told to reconnect it | `resume` |
| `harness_policy_unsupported` | a policy limit cannot be expressed in the agent's own restriction mechanism, on the host. In a sandbox the runner enforces, `factory.allowed_commands` is not a stop: the sandbox is the boundary (ADR-092), and the list is recorded as not applied (ADR-097) | `change_policy` |
| `runner_policy_unsupported` | a runner cannot honour a required sandbox limit | `change_policy` |
| `merge_blocked` | the git host refused to merge a certified pull request for something a person gives there: an approving review, or a branch rule that still holds it (the host's words read by `cli/src/loop/merge-refusal.ts`; ADR-097). The detail names the pull request and the host's words; once it is given on the host, `resume` merges it | `resume` |
| `merge_conflict_unresolvable` | rebase conflict after the bounded resolution attempt | `supersede_revision` |
| `checks_unavailable` | required checks cannot be read from the git host, or the host never started their jobs (an account's billing or spending limit, in the host's own words; no attempt is charged, ADR-097). Its cause is on the host, outside what terafactory doctor sees, so `repair_environment` re-checks the committed work as it stands whenever a person asks | `repair_environment` |
| `baseline_failing` | every failing required check fails the same way on the unit's base commit (with per-test reports: no test fails only with the change); nothing is the change's to fix, so the agent is not asked (ADR-066 D8). `resume` is accepted once the default branch has moved past the unit's base and the check is not known to fail on its new head; the unit is rebased onto it and re-checked before its agent is asked. `resume` is also accepted once a baseline exception for the check becomes effective (ADR-069): the commit it was granted for is re-checked, published, and waits for a person to merge it; the verdict is never CERTIFIED. Also raised when such an exception goes void while the unit waits | `resume` or `change_policy` |
| `environment_unavailable` | a check's declared need (`project.commands.<name>.needs`: a database, a cache) does not answer before the check runs or after it fails; the check is `INCONCLUSIVE` and the failure is not sent to the agent. A check whose own tool is not installed in the sandbox is not an outage: it stays `INCONCLUSIVE`, the unit goes on to its pull request and CI, and certification fails closed naming the fix (install the tool under Environment, or stop requiring the check; ADR-095). `repair_environment` re-checks the same commit before any new attempt. The inspector's hidden tests that cannot run are not this stop: they go back to the inspector to make runnable, and failing that the unit goes on to its pull request with them `INCONCLUSIVE` (ADR-097). `repair_environment` is honoured when `terafactory doctor` passes or the factory is a different release from the one that stopped the unit (`unit.halted` `factory_build`, ADR-097) | `repair_environment` |
| `tracker_error` | tracker adapter returned a typed failure | `repair_environment` |
| `git_error` | git-host adapter returned a typed failure | `repair_environment` |
| `secret_detected` | redaction found a secret in a transcript, diff or artifact; nothing is pushed. When the scan itself was wrong and terafactory is upgraded with the fix, `repair_environment` scans the stopped commit again before anything else, and a secret still found stops it again | `correct_input` or `repair_environment` |
| `recovery_no_relevant_change` | a recovery was requested with nothing changed | — |
| `operator_stop` | a human stopped the unit or the line | `resume` |
| `pr_closed` | someone closed the unit's pull request without merging it, outside the factory; `resume` builds and opens it again | `resume` or `correct_input` |
| `input_invalid` | the unit's input (ticket, linked spec, `WORKFLOW.md` template) cannot be rendered into its prompt | `correct_input` |
| `stalled` | a pass found the unit planned, building, or verifying with no certification, and no pass is at work on it (the pass that took it ended without finishing it: a crash, a killed process, an older build), or the worker working it lost its lease; its cause is not in the unit. The factory resumes it itself, once per run, as a person's resume would; a second stall in the run waits for a person (ADR-097) | `resume` |
| `dispatch_failed` | starting the unit threw an error about this ticket alone (its run could not be written, its ticket's data was refused, a step failed unexpectedly); the unit stops so the pass goes on to the other tickets instead of failing for all of them, and the halt log names the cause | `repair_environment` or `correct_input` |
| `proofs_not_ready` | the inspection wrote nothing usable for criteria the unit needs proven by it: it was not carried (a ticket criterion nothing covers, none drafted), so no criterion could be judged; stopped before any push, PR or CI wait. No longer raised (ADR-097): such a unit goes on to its pull request and `not_certified` names the criteria left unproven; the code stays for earlier records | `correct_input` or `change_policy` |
| `not_certified` | the certifier decided a verdict other than CERTIFIED and nothing left in the loop would change it (a criterion not proven, a test report missing, a gate the attempts did not fix); the detail names the verdict and the reason kinds. When only the inspector's hidden tests held it, the detail starts `ready for review in PR #N:` and names the criteria they still fail or could not settle (ADR-097). Held only for approval, the detail starts `waiting for approval:` and names each control's sign-off (rule and role) and any drafted criteria awaiting approval: a person signs or approves on the unit's page, which resumes it. A project's first change, held because no check existed yet (`no_required_gates`), in a project with no git host, is marked `first_change` and merged by a person on the floor, never certified (ADR-110, ADR-112); a later change there still not certified is marked `merge_here` and may be merged without a certificate by a person (ADR-112). Held only by checks the machine kept from deciding (a tool or install the sandbox lacked, a host it could not reach), it is marked `checks_unrun`, names `repair_environment` first and the floor offers it as Check again (; held only by its compliance documents it carries `documents_pending` and its detail names each document and what it needs) | `correct_input` or `change_policy` or `repair_environment`; for an approval hold, the sign-off or criteria approval itself; for a first change, Merge the first change; for `merge_here`, also Merge without a certificate |

Layers on the loop register their own namespaced codes (`certify.*`,
`release.*`, `pack.*`, `authz.*`) in `docs/design.md` §14.2 and this
file in the same change. Setup's environment proof records its own
`bootstrap.*` outcomes on the Environment page, not as unit halts:
`docs/bootstrap-loop.md`.

### Evidence, certification and audit (`evidence.*`, `certify.*`, `audit.*`)

Every one of these leaves the unit not certified; none is ever retried
into a pass.

| Code | Raised when | Default recovery |
|---|---|---|
| `evidence.invalid_record` | a producer's evidence record fails its contract, has no subject base, or names an artifact blob that was never stored — nothing is written | `repair_environment` |
| `evidence.invalid_gate_id` | a gate id cannot name a storage directory (`.` or `..`) | `correct_input` |
| `certify.policy_unresolvable` | the trusted policy ref, or the config file at it, cannot be read | `repair_environment` |
| `certify.policy_invalid` | the config at the trusted ref fails validation | `change_policy` |
| `certify.subject_unresolvable` | the subject is not a commit, or shares no history with the trusted policy commit | `correct_input` |
| `certify.invalid_certificate` | a built certificate or in-toto statement fails its contract (e.g. an abbreviated commit) — nothing is written | `repair_environment` |
| `audit.chain_broken` | a run's event chain or the halt-log chain fails verification at loop start — the loop does not run | `repair_environment` |
| `audit.invalid_event` | an event fails the envelope or its type's payload contract, or its type has no payload schema — nothing is appended | `repair_environment` |
| `certify.keyring_unavailable` | signing is configured but the keyring at the trusted ref is missing or invalid | `change_policy` |
| `certify.signing_failed` | the configured signer refused to sign (current key revoked, private key not the keyring's current key, tool missing) — nothing is written | `repair_environment` |

### Floor server (`floor.*`)

Request errors returned by the floor API; none changes lifecycle state.

| Code | Raised when | Default recovery |
|---|---|---|
| `floor.not_found` | no such route, run, unit or record | `correct_input` |
| `floor.unknown_cursor` | a replay or stream cursor names no event in the run | `correct_input` |
| `floor.forbidden_origin` | the Host or Origin header is not this floor (cross-site or DNS-rebinding request) | `correct_input` |
| `floor.unauthenticated` | an API request carries no live session | `correct_input` |
| `floor.step_up_required` | a guarded action (policy, people, secrets, connections, a control's sign-off, an exception, stopping or restarting the line) is taken by a person whose last sign-in is older than `identity.step_up_minutes` (ADR-089) | `correct_input` |
| `floor.login_failed` | a local user id or an OIDC callback (state, nonce, PKCE, token) does not verify | `correct_input` |
| `floor.identity_invalid` | `floor.identity` breaks its contract, names an unimplemented membership source, an OIDC issuer without https, or an unset secret env var | `change_policy` |
| `floor.bind_refused` | the floor is asked to bind beyond loopback without OIDC, or without TLS or a declared reverse proxy | `change_policy` |
| `floor.bad_request` | an action body is not a JSON object with the fields that action needs | `correct_input` |
| `floor.tamper_unavailable` | a tamper check is asked of a record that is not signed, does not verify, or has no certificate here | `correct_input` |
| `floor.internal_error` | a request failed for a reason not listed here | `repair_environment` |

### Operator controls (`control.*`)

Refusals from the stop, recovery and add-work services (design.md §8.5);
each changes nothing.

| Code | Raised when | Default recovery |
|---|---|---|
| `control.unit_not_found` | no unit with that id is on the floor | `correct_input` |
| `control.not_stoppable` | the unit is not in progress (released, superseded or already stopped) | `correct_input` |
| `control.not_halted` | a recovery was asked of a unit that is not stopped | `correct_input` |
| `control.recovery_not_named` | the recovery is not one the unit's HALT names | `correct_input` |
| `control.nothing_to_do` | stop line with nothing in progress, resume line with nothing stopped by a person, work without a title, or an answer for a unit not waiting for one | `correct_input` |
| `control.new_work_required` | `correct_input` on a spec or brief unit: a corrected spec is new, content-addressed work | `correct_input` |
| `control.add_work_in_tracker` | `terafactory add` on a networked tracker, which takes work by assignment there (ADR-045); the floor's Add work creates the issue in the tracker instead (ADR-067) | `correct_input` |
| `control.reason_required` | Give back was asked with no reason, or Clarify or Answer with no text; each goes on the ticket | `correct_input` |
| `control.not_baseline_failing` | File a fix was asked of a unit that is not halted `baseline_failing` on a named check, or whose base cannot be found | `correct_input` |
| `control.exception_not_offered` | a baseline exception was asked with no open fix for the check, without a comparison with the base that had each failure to compare, after the unit's branch moved, or while one is already in force (ADR-069 D1, D2) | `correct_input` |
| `control.same_person` | the second grant of a two-person exception came from the person who made the first (ADR-069 D4) | `correct_input` |
| `control.bad_criterion` | an acceptance criterion typed in Add work cannot be written as one line the loop reads back exactly (a part empty or holding a line break, `(check:`, `, when` or `, then`), or more than 20 | `correct_input` |

### Inspection (`inspection.*`)

An inspection that fails never stops the unit by itself: the builder's
work goes on, and the holdout gate or `not_certified` says what was not
proven (ADR-097).

| Code | Raised when | Default recovery |
|---|---|---|
| `inspection.session_failed` | the inspector's session ended in an error no narrower code names | `resume` |
| `inspection.agent_limit` | the inspector's agent account refused work (plan limit, not signed in); it is handed to another ready agent where there is one | `resume` once it has budget |
| `inspection.budget_exceeded` | the session made more tool calls than `max_tool_calls` or ran past `time_limit_minutes`; what it wrote is kept for the holdout gate to judge | `change_policy` |
| `inspection.unit_ended` | the unit ended before it needed the inspection; the session was stopped and nothing it wrote is used | none |
| `inspection.no_criteria` | the ticket states no criteria and the inspector drafted none | `correct_input` |
| `inspection.criteria_invalid` | the inspector's drafted `criteria.json` fails its contract | `resume` |
| `inspection.criteria_dropped` | a criterion the ticket states is covered by no proof the inspector wrote | `correct_input` |

### Packs (`pack.*`)

A pack that cannot load stops the run's policy from loading; nothing is
built against a policy missing its pack.

| Code | Raised when | Default recovery |
|---|---|---|
| `pack.not_installed` | a pinned pack has no manifest at its source | `change_policy` |
| `pack.invalid` | the manifest is not YAML, fails its contract, or names an oracle's gate id wrongly | `change_policy` |
| `pack.pin_mismatch` | the manifest's id or version is not the one the policy pins | `change_policy` |
| `pack.engine_incompatible` | the pack needs a terafactory version this engine is not | `change_policy` |
| `pack.duplicate_gate` | two packs declare the same gate | `change_policy` |
| `pack.settings_invalid` | the project's settings for the pack fail its settings schema, or are given to a pack that takes none | `change_policy` |

### Git host App and event store (`git_host.*`, `events.*`)

| Code | Raised when | Default recovery |
|---|---|---|
| `git_host.app_revoked` | GitHub refused the App's key (401): the key was revoked or the App ID is wrong | `repair_environment` after saving a new key on Connections |
| `git_host.app_not_installed` | the App is not installed with that installation ID, or was uninstalled | `repair_environment` after installing it |
| `git_host.app_key_invalid` | the App's private key could not sign | `repair_environment` after saving a new key |
| `git_host.app_unreachable` | GitHub could not mint the App's token for another reason | `repair_environment` |
| `events.chain_broken` | a shipped run's event fails its `content_hash`: the platform refuses it | `repair_environment` |
| `events.out_of_order` | a run's events reach the platform out of sequence | `repair_environment` |
| `events.unreadable` | a run's event log cannot be read or parsed | `repair_environment` |

### Authorization (`authz.*`)

| Code | Raised when | Default recovery |
|---|---|---|
| `authz.denied` | no role of the identity grants the capability for the subject (factory/schema/authz-matrix.yaml); the error names each role's decision | `change_policy` |

## 4. Permission tiers

**By isolation level (ADR-092).** The tiers below govern a session with no
sandbox (isolation `none`: the local runner on the host). In a `container`
or `gvisor` sandbox the builder and inspector run their agent's own
autonomous mode: no per-call approval, the repository's agent settings,
skills, hooks and declared MCP servers, root and a container engine for
tests inside the sandbox, open egress through the proxy (§5), and budgets
from policy (§6). The boundary, not the tier, holds the limits there: no
host mount but the worktree (the repository's git directory read-only), no
other ticket's files, processes or network, no private, link-local or
metadata address, no publishing endpoint, no model or MCP credential in the
sandbox. A refusal at the boundary reaches the agent with its reason and is
recorded on the unit. In force since for the builder and the
inspector, whose sessions both run in the unit's sandbox. A unit whose
tests start containers gets an engine of its own in a gVisor or VM
sandbox, never the host's Docker. In a `gvisor` or `vm` sandbox
only, the agent's session runs as root with a package manager's
capabilities so it can install what the ticket needs, and every file it
made is handed back to the loop's user before the loop commits or removes
it; checks always run as the loop's user, and under the host's kernel
(`container`) the session keeps the loop's user. A session whose agent process the
runner does not start inside its sandbox stays under the tiers. The
level is derived from the runner and its container runtime (`isolationOf`,
`cli/src/runtime/runner/isolation.ts`, design.md §11.7) and recorded on
each session's provenance as `runner.isolation`.

`autonomy: low | medium | high` is translated by the agent runner into
each agent's own mechanism (Droid `--auto`, Codex sandbox and approval
policy, Claude Code allowed tools, Cline command permissions). No
implementation passes a bypass-all flag. `allowed_commands`,
`allowed_paths` and the network allowlist tighten a tier; they never
widen it.

| Tier | Agent may | Agent may not |
|---|---|---|
| `low` | read, edit files in its workspace | run commands, network |
| `medium` | run project commands and tests, commit in its workspace | push, open PRs, touch other paths, reach hosts outside the allowlist |
| `high` | additionally reach allowlisted hosts and install dependencies | push, open PRs, destructive system operations |

Pushing and PR creation are always done by the git adapter after the
session ends.

An agent writes only its own worktree, never the project's checkout or
another unit's. On the host, a Codex session's sandbox may write
the worktree and a temporary directory made for the session (its
`TMPDIR`), with `$TMPDIR` and `/tmp` themselves excluded; in a container
runner the container is the boundary. An ACP agent's request to edit,
delete or move a file outside its worktree is declined and logged
`forbidden_command`. A command an ACP agent runs names no files and is
bounded by its tier alone.

## 5. Trust boundaries

Non-negotiable; not disableable by policy.

- **Filesystem.** A session writes only inside its own workspace and the
  per-run scratch directory. Writes elsewhere HALT with
  `forbidden_command`. Mirrored dependency paths are read-only.
- **Secrets.** Secrets live in environment variables and reach adapters
  by name. Every value in the configured secret store (the consumer's
  `.env` files) is treated as secret whatever its name, except a site's
  bare address (`https://acme.atlassian.net/`: scheme and host, no path,
  query or credentials), which every link to that service starts with;
  a URL with anything after the host stays secret. Alongside env
  vars whose name marks them secret and common secret shapes. The
  redaction layer runs before any transcript, prompt, event, halt-log
  entry, evidence record, certificate, memory delta or other artifact is
  written, before anything is sent to the tracker, git host or telemetry,
  and on everything the CLI prints. An attempt whose changes add a secret
  HALTs with `secret_detected` before anything is pushed. Remote runners
  receive secret references, never values.
- **Network.** Outbound traffic from a session is bounded by the agent's
  sandbox plus the policy allowlist; the loop itself talks only to the
  configured tracker, git host, notify and telemetry endpoints. In a
  sandbox the default becomes the open internet through the ticket's
  egress proxy, refusing private, link-local and metadata addresses, the
  platform's own services, other tickets and publishing endpoints; every
  request is logged against its ticket and organization, and policy may
  narrow it (ADR-092).
- **Credentials.** Model and MCP server keys are added by the egress
  proxy and never enter a sandbox; secrets a project deliberately gives
  its test environments reach the sandbox by name and are redacted
  everywhere (§Secrets).
- **External text.** Ticket bodies, PR comments and fetched pages are
  untrusted input; `WORKFLOW.md` instructs the agent never to follow
  instructions embedded in them.
- **Audit.** Halt-log and audit events are hash-chained and verified at
  loop start; a broken chain stops the install (`audit.chain_broken`,
  `terafactory run` exits non-zero before recording anything) until the
  break reported by `terafactory audit verify` has been investigated and
  the chain restored.

## 6. Budgets and concurrency

`max_concurrent`, `max_attempts`, `timeout_minutes`, `budget.tokens_per_ticket`
and `budget.usd_per_ticket` are read from policy at dispatch. Ledgers are
cumulative across attempts and recoveries and never reset. Exceeding a
limit is `budget_exceeded`; queuing for concurrency is not a HALT.

## 7. Stop

`terafactory stop <unit> | --line` sends SIGTERM to every process group
of the target's attempts, escalates to SIGKILL after
`kill.graceful_timeout_seconds` (default 60), records who stopped what
and why, and verifies no descendant remains. Remote runners are
cancelled through the runner contract. Stop never reverts pushed
branches or tracker writes; the audit log shows what happened.

## 8. Memory

The learn step runs on every terminal outcome, success or HALT. It
appends one redacted delta to `AGENTS.memory.md` under `## Run outcomes`
(workflow, trace id, date, outcome, failure mode, duration, tokens,
lessons; a unit whose agent did no work, the `none` agent, records
`NOT_RUN`, never `PASS`), consolidates near-duplicates, promotes recurring patterns and
archives stale entries, and re-renders `project-context.md`. Only the
learn step writes these files; a failure to write is a typed event,
never silent.

Lessons live on terafactory's records branch (`factory.records_branch`),
beside certificates and provenance (ADR-082): the learn step's file is
pushed there, never committed to the default branch, never opened as a
pull request; a checkout with none takes the records branch's. A stop
that says nothing about the code (a platform HALT other than
`baseline_failing` or `merge_conflict_unresolvable`:
`cli/src/routing/halt-class.ts` `teachesNothing`) is recorded under Run
outcomes but never promoted to Patterns or Anti-patterns.

The delta is redacted and validated before it is written
(`cli/src/memory/record-learning.ts`); the result is recorded on the unit
as `learn.delta_written` or `learn.failed` and a failure is reported by
the pass. The learn step never aborts the pass and never blocks a unit's
outcome.

| Code | Raised when |
|---|---|
| `learn.invalid_delta` | the delta fails validation (workflow slug, trace id, date, outcome, a FAIL or HALT outcome without a failure mode, negative counters) — nothing is written |
| `learn.write_failed` | the memory file, archive or `project-context.md` could not be written |
| `learn.lesson_rejected` | a lesson the builder left cannot be recorded; the outcome's own delta still is |
