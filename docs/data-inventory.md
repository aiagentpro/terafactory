# Data inventory: provenance and telemetry

FR-REG-06. Every field terafactory records about how a change was
made (the session provenance record, `factory/schema/contracts/provenance.schema.yaml`)
and every field that can leave a repository as shared telemetry
(`factory/schema/contracts/telemetry.schema.yaml`), with its purpose,
whether it is personal data, the lawful basis for processing it, where it
is kept and for how long. `tests/schema/data-inventory.test.ts` fails when a
field is added to either schema without a row here.

terafactory is a hosted service (ADR-096). The customer is the controller
of everything below; terafactory processes it on the customer's behalf on
the platform, in the stores below. The repository itself receives only the factory's branches, pull
requests and its records branch. The run-directory paths below are where
the engine keeps each record inside the project's checkout on the
platform's data volume.

## Where it lives and how long

| Store | Contents | Leaves the repository? | Retention |
|---|---|---|---|
| `.terafactory/runtime/runs/<run>/attempts/<unit>/<n>/provenance-attempt-<n>.json` | Session provenance records for changes made through the loop | No | Until `terafactory audit prune --apply` removes the run, `audit.retention_days` (default 365) after it ended |
| `.terafactory/runtime/runs/<run>/inspection/<unit>/` | The inspector session's provenance record | No | With its run, as above |
| `.terafactory/provenance/external/<commit>.json` | Provenance reconstructed for a change made outside the loop | No | `audit prune --apply` removes records older than `audit.retention_days` |
| `.terafactory/telemetry/shared/<window end>.json` | Exact copies of aggregate telemetry sent with `telemetry share` | A copy was sent, only with `telemetry.share: true` | `audit prune --apply` removes copies older than `audit.retention_days` |
| The telemetry endpoint | The aggregate export, as sent | Yes, opt-in | Set by whoever operates the endpoint; restrict where it may be with `telemetry.allowed_regions` |
| `.terafactory/runtime/code/reads/events.jsonl` | Who downloaded the code from the Git page (zip or bundle), with their roles, the commit and trace id (ADR-114); never the code | Written by the floor before the download is sent; never sent on | Kept with the project's audit trail; deleted with the project |

Prompts, transcripts and ticket text are stored next to the provenance
record in the run directory (secrets redacted) and never leave the
repository through provenance or telemetry: provenance keeps only their
`sha256` digests.

On the hosted platform the project's checkout is on the platform's data
volume, and the platform also keeps each session's provenance record, its
prompts and its transcript in the organization's object storage,
encrypted under the organization's key (design.md §11.13).
Provenance records are kept while the organization exists; prompts and
transcripts follow the plan's transcript retention (90 days by default).
Ticket text, unit state and traceability stay on the data volume; the
event log, kept in the platform's database, records what happened to each
unit.

## Session provenance record

Lawful basis, unless the row says otherwise: the customer's legitimate
interest (GDPR Art. 6(1)(f)) in knowing how each change to its software was
made, for supply-chain integrity, audit and incident response.

| Field | Purpose | Personal data | Notes |
|---|---|---|---|
| `schema_version` | Contract version for readers | No | |
| `provenance_id` | Identifies the record; its time orders records | No | ULID |
| `unit_id` | The unit (ticket) the change was for | No | A tracker key |
| `attempt_no` | Which attempt of the unit | No | |
| `run_id` | The run that made it | No | |
| `trace_id` | Correlates logs, events and halts | No | Random UUID |
| `station` | Builder or inspector | No | |
| `session_id` | The agent session, to compare builder and inspector sessions | No | The agent's own session id |
| `completeness` | Whether the loop saw the whole session or it was reconstructed | No | |
| `agent.id` | Which agent made the change | No | |
| `agent.version` | Its version | No | |
| `agent.protocol` | How terafactory talked to it | No | |
| `model.provider` | The model's vendor | No | |
| `model.name` | The model | No | |
| `model.reasoning_effort` | Its effort setting | No | |
| `model_asked.name` | The model policy asked for (`factory.models`) | No | |
| `model_asked.reasoning_effort` | The effort policy asked for | No | |
| `runner.kind` | Where the session ran | No | |
| `runner.image_digest` | The pinned image it ran in | No | |
| `runner.isolation` | What stood between the agent and the host: none, container, gvisor or vm | No | |
| `runner.environment_id` | Which environment ran it, to detect a changed toolchain | Pseudonymous device data | A digest of environment facts, not the facts |
| `inputs.prompt_digest` | Binds the exact prompt without storing it | No | `sha256` only; prompt text may hold personal data and stays in the run directory |
| `inputs.workflow_digest` | Binds the instructions in force | No | `sha256` |
| `inputs.policy_digest` | Binds the policy in force | No | `sha256` |
| `inputs.ticket_class` | Groups outcomes for routing | No | A project-defined label; leaves only if listed in `telemetry.share_classes` |
| `inputs.permission_tier` | Shows which permission tier the session ran under | No | `low`, `medium` or `high` |
| `inputs.allowed_commands` | Shows the command allowlist the session ran under | No | Command prefixes from the project's policy |
| `inputs.agent_settings` | Shows whether the session ran without the operator's personal agent settings, or with the repository's own in a sandbox | No | `isolated`, `operator` or `repository` |
| `inputs.write_scope` | Shows where the session could write | No | Paths relative to the workspace |
| `inputs.context_providers[].id` | Which context the session had | No | |
| `inputs.context_providers[].version` | Its version | No | |
| `inputs.lessons` | The headings of the lessons the attempt's instructions carried | No | Headings are a workflow, a date and a trace id, written by the learn step, redacted |
| `execution.transcript_digest` | Binds the session transcript without storing it | No | `sha256` only |
| `execution.tool_calls.count` | How much the agent did | No | |
| `execution.tool_calls.by_kind` | What kinds of tool calls | No | |
| `execution.tool_calls.blocked_by_policy` | How often policy refused it | No | |
| `execution.files_written` | Which files the change touched | No | Repository paths |
| `execution.commits[].sha` | The commits the attempt made | No | |
| `execution.commits[].message_digest` | Binds the commit message without storing it | No | `sha256`; the message itself is in git history |
| `execution.cost.tokens_in` | Cost accounting | No | |
| `execution.cost.tokens_out` | Cost accounting | No | |
| `execution.cost.usd` | Cost accounting | No | |
| `execution.cost.usd_source` | Cost accounting: reported, or priced from policy's rate card | No | |
| `execution.cost.duration_ms` | Cost accounting | No | |
| `interventions[].actor.kind` | Whether a person or the system intervened | No | |
| `interventions[].actor.id` | Who stopped or recovered the unit | Yes: a person's floor identity | Lawful basis: legitimate interest in accountability for changes to production software, and legal obligation where the customer is regulated. Kept only in the customer's repository; minimised to the identity the floor already uses |
| `interventions[].action` | What they did | No | |
| `interventions[].ts` | When | No | |
| `signature.key_id` | Which key signed the record | No | A key id, not a person |
| `signature.sig` | The signature | No | |

## Shared telemetry (opt-in)

Sent only with `telemetry.share: true`, to `telemetry.endpoint`, over
HTTPS. Aggregates over at least `telemetry.min_sample_size` units (default 5)
per ticket class and agent; no field identifies a person, a repository, a
change or a file. Not personal data. Lawful basis for the customer's
decision to share: its legitimate interest in better agent routing,
exercised by explicit policy (the setting is reviewed like any policy
change).

| Field | Purpose | Personal data | Notes |
|---|---|---|---|
| `schema_version` | Contract version | No | |
| `window.since` | Start of the period aggregated | No | |
| `window.until` | End of the period aggregated | No | |
| `statistics[].ticket_class` | Kind of work | No | Only names listed in `telemetry.share_classes` or `default`; every other class is sent as `other` |
| `statistics[].agent` | Which agent | No | A fixed vocabulary |
| `statistics[].sample_size` | How many units the numbers rest on | No | Never below `telemetry.min_sample_size` |
| `statistics[].pass_rate` | Share certified | No | |
| `statistics[].mean_attempts` | Attempts per unit | No | |
| `statistics[].cost_per_certified_usd` | Cost per certified change | No | Null when nothing certified |
