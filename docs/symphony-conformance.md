# Symphony conformance

Status: v1 (W1-CONTRACT-000, frozen). Companion to `docs/design.md` §3
(the loop) and §7 (run and unit lifecycle).

terafactory's orchestrator core is a conformant implementation of the
[OpenAI Symphony service specification](https://github.com/openai/symphony)
`SPEC.md` (draft v1, Apache-2.0). This document is the record the
specification itself asks for: "Implementations MUST document the
selected behavior" for anything the spec leaves implementation-defined,
plus every place terafactory extends the spec beyond its normative text.

Conformance is proven, not just documented: the parity fixture in
`tests/fixtures/contracts/unit-transitions/` runs the same seeded tracker
tickets that the Elixir reference implementation (`openai/symphony`
`elixir/`) runs, and both must reach the same terminal outcome per ticket.

## 1. Implementation-defined choices (SPEC.md §2.1 boundary)

| Spec section | Choice terafactory makes |
|---|---|
| §3.1 Agent Runner | Two clients: Codex app-server (native, per the spec's default) and Agent Client Protocol (ACP), covering Claude Code, Cline, OpenCode, Kimi Code and DeepSeek Harness (ADR-054). The spec names only the Codex app-server. |
| §5.3.6 `codex.approval_policy` / `thread_sandbox` / `turn_sandbox_policy` | Driven by `factory.autonomy` (`low\|medium\|high`, `design.md` §11.1) rather than exposed as raw pass-through Codex config in `WORKFLOW.md`. `WORKFLOW.md` may still override per the spec's escape hatch. |
| §8.1 Poll loop, §5.3 `polling.interval_ms`, §8.4 backoff | `terafactory run` (no `--once`) runs a pass every `polling.interval_ms` (default 30 000; `--interval` overrides), backs off after a failing pass (interval × 2ⁿ, capped at 5 minutes, reset on success) and pauses while the line is stopped from the floor (`cli/src/loop/line.ts`). Per-issue retry of a worker that exited is terafactory's run-until-merged attempt loop; stall detection is the attempt's `timeout_minutes`. The loop's state is `.terafactory/runtime/line.json`; one loop per project. |
| §5.3.1 `agent.max_concurrent_agents` | Sourced from `agentic.config.yaml.factory.max_concurrent`, not only `WORKFLOW.md` front matter — `WORKFLOW.md` overrides the config default when present. |
| Harness result shape (`design.md` §16.9) | `cost` and `tokens` are documented as two separate result fields with no shape given for either; terafactory collapses them into the one `{tokens_in, tokens_out, usd}` object already used by the `attempt.finished` event payload (`harness-result.schema.yaml`), so cost has exactly one shape everywhere it appears. |
| §7 Orchestration state machine | Extended, not replaced: terafactory adds `certified`, `releasing`, `released` and `superseded` states after the spec's terminal states, to carry a unit through certification and release (`design.md` §7.3). The spec's own states (queued/dispatched/running/etc.) map onto terafactory's `queued`→`building`→`verifying`. |
| §9.1 Workspace root | Defaults to `.terafactory/runtime/worktrees/<unit_id>` inside the repository rather than a system temp directory, so worktrees survive a process restart and are inspectable from the floor (`design.md` §11.2). |
| §11 Issue Tracker Integration | `kind: kanban-md` is a terafactory-specific adapter (`FR-LOOP-04`) reading a Markdown file as the tracker, in addition to the spec's provider-adapter model. |
| §13.7 HTTP Server Extension | Not implemented as specified (a debug/status server bolted onto the orchestrator process). terafactory's equivalent is the floor server (`design.md` §13), a separate, authorization-aware surface reading the same event stream — deliberately not the same process. |
| §14 Failure Model | terafactory's HALT vocabulary (`factory/guardrails.md` §3) is a superset of the spec's failure classes, each mapped to one of the five typed recovery actions in `design.md` §7.4 (ADR-042), which is stricter than the spec's open-ended "operator intervention." |
| §15.2–§15.4 Trust boundary, filesystem, hooks | terafactory does not assume a single trust posture (the spec explicitly leaves this open). The boundary is decided by the runner, never the agent (`FR-EXEC-02`): inside a container, gVisor or VM sandbox the runner enforces, the agent runs at full strength (Codex with `approval_policy: never` and an `externalSandbox` policy, Claude Code in its own autonomous mode) with the sandbox and its egress proxy as the boundary (ADR-092); on the host the default is `autonomy: medium` with an explicit command/path/network allowlist, and nothing ever sets `approval_policy: never` — see §2 below. |
| §5.4 Prompt Template Contract | "Liquid-compatible semantics are sufficient" per the spec; terafactory implements the minimal subset the spec actually requires (`{{ path.to.value }}` interpolation, a `{{ value \| filter }}` / `{{ value \| filter: "arg" }}` pipeline, unknown variable/filter both fail rendering) rather than vendoring a full Liquid engine (`cli/src/loop/workflow.ts`). |
| §5 One `WORKFLOW.md` per repository | Kept: `WORKFLOW.md` is the builder station's instruction. Other stations' instructions (the inspector's and setup's) are separate station skills under `factory/skills/` (ADR-073), so a Symphony-only runner reading `WORKFLOW.md` still sees exactly the builder's contract. |
| §5.4 Empty prompt body | The spec leaves the prompt for an empty `WORKFLOW.md` body to the implementation. terafactory uses its standard work (`cli/src/loop/standard-work.ts`), the same text `terafactory init` writes as a new project's `WORKFLOW.md` body, instead of a one-line generic prompt. |
| §6.2 Dynamic Reload Semantics | Implemented as mtime-based polling rather than `fs.watch`, per the spec's own hint ("also re-validate/reload defensively... in case filesystem watch events are missed") — native watch APIs are unreliable across filesystems; polling is portable and exactly the defensive behavior named. |
| §11 Issue Tracker Integration, `kanban-md` file format | The spec defines the two REQUIRED adapter operations and the normalized `Issue` shape but nothing about kanban-md specifically (it's a terafactory extension, FR-LOOP-04). File format: `## <State>` headings, `- [<identifier>] <title> #label (pN)` items, and lines indented two or more spaces under an item as its description (`cli/src/loop/kanban-tracker.ts`) — invented for this implementation, no upstream reference to match. |
| §9.2/§9.3 Workspace = a bare directory | Extended per design.md §11.2: terafactory's workspace is a detached `git worktree`, not a bare directory the spec leaves population of to hooks — repository state is the workspace's whole point here, so git worktree creation is built in rather than left to an `after_create` hook. Ignored-dependency mirroring (read-only clone-or-copy, chmod-enforced) and git-exclude registration are additions §9.3 explicitly leaves implementation-defined. |
| §10 Agent Runner Protocol, exact wire shape | The spec explicitly defers protocol schema/method names to "the targeted Codex app-server version" rather than prescribing one. `cli/src/harness/codex-client.ts` is built against the real method names/framing fetched from the live Codex app-server protocol docs at implementation time (`initialize`/`thread/start`/`turn/start`, `item/*` notifications, `item/*/requestApproval` server-initiated requests) — a future Codex version may rename/restructure these; the spec itself says the Codex protocol controls in that case, not this file. |
| §10.5 Approval policy | `cli/src/harness/permission-tier.ts` (W3-RUNNER-003) translates `factory.autonomy` into Codex's `sandboxPolicy`/`approvalPolicy` fields (never `dangerFullAccess`, and `externalSandbox` with `approvalPolicy: never` only for a session the runner put in a sandbox — asserted by `assertNeverBypassAll`, not just intended) and into which ACP `session/request_permission` option kinds this client answers on its own. §5.3.6 defers the exact accepted sandbox/approval values to "the targeted Codex app-server version": checked against `codex app-server generate-json-schema` for codex-cli 0.154.0 during the conformance run (the earlier `on-failure` value is rejected there with -32600), the mapping is `untrusted` (low) or `on-request` (medium, high; high adds network) with a `readOnly`/`workspaceWrite` sandbox, and every request the client sends is validated against the vendored schema slice `tests/fixtures/codex-app-server/v0.154.0.schema.json` in CI. As of W3-RUNNER-004, an approval/permission request is checked against the worktree/network allowlist (`cli/src/harness/allowlist.ts`) before either client's tier-based auto-accept logic gets a say: a violation is declined and audited as a `forbidden_command` halt-log entry regardless of tier. |
| §10.5 Approval/permission request → target correlation | Codex's `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` carry the command/cwd/path directly, so `cli/src/harness/codex-client.ts`'s allowlist check is exact. ACP's `session/request_permission` carries the tool call: `cli/src/harness/acp-client.ts` checks every file a writing call (`edit`, `delete`, `move`) would change, from its `locations` and its raw input's `file_path`/`path`/`notebook_path`, and falls back to a title seen in a prior `tool_call` notification. A call that runs a command names no files, so ACP gives no path to check for it — weaker than Codex's sandbox. Documented, not silently accepted. Codex's sandbox writes only to the worktree and the session's own `TMPDIR`: `excludeTmpdirEnvVar` and `excludeSlashTmp` are set, because Codex otherwise lets every session write anywhere under `$TMPDIR` and `/tmp`, where the project itself may live. In a container runner the container is the boundary and the defaults stay. |
| §11.1 step 1/4, transcript location (W3-RUNNER-005) | The spec's own reference layout (`design.md` §11.2) writes `prompt.md` under `attempts/<unit>/<n>/` but doesn't say where the harness client's transcript lives relative to it. Both clients derive the attempt directory from `dirname(promptPath)` (the caller already resolved it when writing the prompt) and write a redacted `transcript` file as its sibling, reporting the path via `HarnessClientResult.transcript_path`. Transcript content is a plain-text line log (`[agent] ...`, `[tool-call]`/`[file-change] ...`, `[approval:*]`/`[permission] ... -> decision`), not the raw protocol frames — sufficient for post-hoc review without re-deriving wire-level parsing. |
| §10.5, secret redaction (W3-RUNNER-005, NFR-SECURITY-01) | `cli/src/harness/redaction.ts` runs before either client's transcript write or `final_message` is returned. Two layers: exact-match on the value of every currently-set env var whose *name* looks secret-holding (`KEY\|TOKEN\|SECRET\|PASSWORD\|CREDENTIAL\|_PAT\|PRIVATE`, ≥8 chars), plus named regexes for common secret shapes (GitHub/OpenAI/AWS/Slack tokens, PEM private key blocks, Bearer headers) for secrets that leak into agent output without living in this process's own environment. Deliberately not a blanket high-entropy heuristic — that would mangle the legitimate long hex/base64 strings (git SHAs, hashes) coding-agent transcripts are full of. |
| §11.1 step 5, "publish" idempotency (W3-RUNNER-006) | design.md describes the step as `tera_git_push` and `tera_git_pr_open` (or update the existing PR on a retry), and separately claims `tera_git_pr_create` itself "returns existing PR number if already created" — but the shipped `github.sh` doesn't implement that idempotency (`gh pr create` errors if a PR already exists for the branch). `cli/src/loop/publish.ts` implements the idempotency at the orchestration layer instead: push, then `tera_git_pr_list_for_branch` before ever calling `tera_git_pr_create`, returning the existing open PR untouched on a retry rather than attempting (and failing) a duplicate create. A host reporting `not_configured` for PR listing (git=none) skips PR logic entirely — pushing the branch is that host's whole publish step. |
| §11.3, dependency-frontier scheduler (W3-RUNNER-008, FR-PLAN-03, FR-EXEC-04) | `cli/src/loop/scheduler.ts`. §11.3 step 1 names dependency satisfaction as "carries the policy-required typed result" — it is checked as "the dependency unit's state has reached `verifying` or later" (`DEPENDENCY_SATISFIED_STATES`), written before certification was built and not yet narrowed to a certified result; it may be narrowed, never widened. §11.3 step 2's tiebreak order ("rank, then risk, then age") doesn't specify sort direction for risk or age: this implementation orders low risk before high (an autonomous scheduler with no human triage loop prioritizes the safest available work) and older before newer (standard starvation avoidance). Rank itself is dependency-chain *depth* (0 for no dependencies), not a total order — a linear topological order (e.g. `topoSort`, used elsewhere for the plan-time file-touch/dependency graph) would make every unit's rank distinct and leave risk/age dead code for units with no dependency relation to each other. |
| §3.2 step 3 / §11.1 step 1, prompt assembly (W4-PLAN-001, FR-PLAN-01) | `cli/src/loop/prompt.ts` builds each attempt's prompt: the strictly rendered `WORKFLOW.md` template, then the ticket, a linked spec, `AGENTS.md` and the newest `DEFAULT_LESSON_COUNT` (5) entries of `AGENTS.memory.md` (Run outcomes, Anti-patterns, Patterns), redacted before it is written to `attempts/<unit>/<n>/prompt.md`. The spec has no notion of a linked spec; terafactory's convention is a `Spec: <repo-relative path>` line in the ticket description, the one link every tracker body can carry without a tracker-specific field. The spec must resolve (symlinks included) inside the unit's worktree; otherwise `LinkedSpecError` (`linked_spec_unreadable`). A ticket without one plans from its body and the repository alone — no separate planning phase, no planning framework. |
| §3.2 steps 4–8, "run until merged" (W3-RUNNER-007, FR-LOOP-03) | `cli/src/loop/run-until-merged.ts` composes the harness client (behind the `HarnessClient` interface, `cli/src/harness/harness-client.ts` — never a concrete protocol class, so the loop never branches on which client it holds), `publish.ts`, and a bounded poll of `tera_git_pr_checks` into one unit's attempt loop. A failing check's name/link is rendered into a sibling `prompt-attempt-<n>.md` and fed to the SAME session via `harness.resume()` (same worktree/branch, per FR-LOOP-03) — the loop never re-runs `harness.run()` for a retry. Scope split from W3-RUNNER-009 ("merge queue with evidence invalidation"): this story calls `tera_git_pr_merge` directly once checks are green (when `factory.auto_merge` is true) with no queueing/batching; the merge-queue story adds invalidation logic on top when multiple units are in flight concurrently — this module doesn't know that concurrency exists. A publish failure or an unreadable/timed-out check status is an immediate typed HALT (`git_error` / `checks_unavailable`) rather than consuming an attempt — retrying the agent cannot fix a broken adapter call or a host outage; only an actual failing *check result* is fed back as agent feedback. |

## 2. Extensions beyond the spec

These are terafactory requirements with no equivalent in `SPEC.md`; they
do not conflict with the spec, they add to it:

- **No bypass-all permission mode outside a sandbox** (ADR-037,
  `FR-EXEC-02`). The spec's own reference `WORKFLOW.md` sets
  `approval_policy: never` and `networkAccess: true` unconditionally.
  terafactory allows that only inside a sandbox the runner enforces, where
  the sandbox and its egress proxy are the boundary (ADR-092); on the host
  the harness adapter contract (`design.md` §16.9) refuses to start a
  session if a policy limit cannot be expressed in the target agent's own
  mechanism, rather than falling back to no limit.
- **Session provenance** (`FR-PROV-01`, `design.md` §9.10): every attempt
  produces a provenance record bound into the eventual certificate. The
  spec's `Live Session` entity (§4.1.6) is a runtime bookkeeping struct;
  terafactory's provenance record is a durable, signed artifact.
- **Evidence-bound certification** (`FR-CERT-*`, `design.md` §9): the spec
  has no concept of certification. A unit reaching the spec's terminal
  tracker state is, for terafactory, only eligible for certification —
  a separate step recomputes the verdict from evidence, independent of
  the orchestrator.
- **Typed recovery, not free-form retry** (`FR-RUN-03`, ADR-042): the
  spec's §8.4 retry/backoff is transient-failure recovery within one
  attempt; terafactory adds a distinct, operator-invoked typed-recovery
  layer (`resume | repair_environment | correct_input | change_policy |
  supersede_revision`) for HALTs the retry loop does not resolve.
- **Multi-tracker parity as a first-class requirement** (`FR-INTAKE-02`):
  the spec's adapter model already allows this, but terafactory requires
  golden contract-test parity across every shipped tracker adapter, not
  just documentation of the interface.

**Known gap for W8-INTAKE-002**: `cli/src/loop/tracker.ts`'s
`TrackerAdapter` interface (`fetchIssuesByStates`/`fetchIssuesByIds`,
§11.1) is the loop's actual polling contract, built for 
(`kanban-tracker.ts`). It is a different, narrower shape than the
pre-existing `factory/adapters/tracker/{jira,linear,github,none}.sh`
shell functions (`tera_tracker_list_sprints`, `get_sprint_issues`,
`get_issue`, ...), which predate the Symphony-loop reset and were built
for the deleted sprint/phase-pipeline model. W8-INTAKE-002 (GitHub/Jira/
Linear/custom intake) needs either a thin TypeScript adapter per
tracker implementing `TrackerAdapter` on top of the existing shell
functions, or new adapters entirely — not yet decided; flagged here so
it isn't rediscovered as a surprise.

## 2a. ACP verification spike (W3-RUNNER-002 prerequisite, ADR-054)

design.md §11.1 requires this spike ("The verification spike for ACP
coverage precedes dependent W3 units") before building the ACP client.
Recorded here, 2026-09-25:

- **Source**: `https://agentclientprotocol.com` (Apache-2.0,
  `agentclientprotocol/agent-client-protocol` on GitHub — the protocol
  ADR-054 names for Claude Code/Cline/OpenCode/Kimi Code/DeepSeek
  Harness), fetched live for this spike.
- **Transport**: newline-delimited JSON-RPC over stdio, one message per
  line, no embedded newlines — identical framing to the Codex app-server
  protocol (§10), differing only in that ACP messages carry a literal
  `"jsonrpc":"2.0"` field where Codex's do not. **Conclusion: one shared
  transport (`cli/src/harness/jsonrpc-stdio.ts`) genuinely serves both
  protocol families** — this validates ADR-054's "one client" claim at
  the transport layer, not just as an aspiration.
- **Methods confirmed**: `initialize` (protocolVersion + capabilities
  negotiation), `session/new` (cwd + mcpServers -> sessionId),
  `session/prompt` (sessionId + content blocks -> stopReason),
  `session/update` (streaming notification: `agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`,
  `usage_update` variants), `session/request_permission` (agent-
  initiated request; client replies with `outcome: selected|cancelled`).
- **Decision**: proceed with one `AcpClient` implementing
  `HarnessClient` (`cli/src/harness/acp-client.ts`), built on the shared
  transport, exactly as ADR-054 specifies. No per-vendor shell adapter.
- **Not verified by this spike** (documented gap, not silently
  skipped): an actual live handshake against a real ACP-speaking agent
  binary. **Closed by the conformance run (2026-09-26):**
  `tests/integration/harness-conformance.test.ts` drives
  `@agentclientprotocol/claude-agent-acp@0.81.2` (Claude Code over ACP;
  rerun on 0.88.0 with Claude Code 2.1.295 and codex-cli 0.162.0 on
  2026-10-09) and `codex app-server` through `terafactory run --once` on
  `examples/conformance/reference-unit`. The real agents exposed what the
  fixtures could not, all fixed with a regression test each: ACP
  messages need the `"jsonrpc":"2.0"` envelope (the Codex app-server
  omits it — now a per-session transport dialect, and the fake ACP agent
  drops messages without it); a resumed ACP attempt must `session/load`
  before `session/prompt`; both clients must close the agent process on
  every error path; the handshake timeout is configurable
  (`WORKFLOW.md` `agent.read_timeout_ms` — an agent started through npx
  needs more than 5 s); a failed Codex turn's own error (e.g.
  `usageLimitExceeded`) is surfaced into `final_message` and the HALT
  detail. Against codex-cli 0.154 specifically: turn events are filtered
  by `threadId`, because Codex runs sub-agents on their own threads and a
  sub-agent's `turn/completed` must not end the unit's turn; item shapes
  follow 0.154 (`fileChange.changes[].path`, a string
  `commandExecution.command`, usage from `thread/tokenUsage/updated`);
  approval replies are `{decision}` objects (a bare string is unparseable
  and left Codex waiting on its `git commit` approval), validated against
  the vendored response schemas; a file-change approval is checked against
  the paths its `fileChange` item announced (it carries no path itself)
  and declined as `unannounced_file_change` when none were; a server
  request the client does not handle gets a JSON-RPC `-32601` reply
  instead of none; and allowlist paths compare symlink-resolved, since a
  real agent reports `/private/var/...` for a worktree the loop knows as
  `/var/...`. The harness itself strips node:test's `NODE_TEST_CONTEXT`
  before dispatch and requires the reference unit's three tests to run,
  not merely exit 0 — inherited, that variable makes a nested
  `node --test` skip every file and pass.

## 2b. Real-subprocess test density (W3-RUNNER-004 finding)

`jsonrpc-stdio.ts`'s class doc already records that a detached
grandchild reliably hung a *later* test *file* under node:test's
default parallel-file execution (fixed by `--test-concurrency=1`).
W3-RUNNER-004 surfaced a related, narrower hazard while adding two more
real-subprocess integration tests to `tests/harness/codex-client.test.ts`:
with `--test-concurrency=1` already in effect (so files run strictly
sequentially), growing that one file from 6 to 8 sequential
subprocess-spawning tests — several of them gated on an approval
round-trip before the fixture exits — reproduced a genuine hang in
roughly half of repeated runs (measured: 7 hangs in 10 runs), diagnosed
as an fd-reuse race between one test's subprocess teardown and the
next test's spawn. `tests/harness/acp-client.test.ts` did not show the
same hang at 9 tests, plausibly because its fixture never gates the
turn's completion on the approval reply, so its subprocess lifetimes
are shorter and more uniform. Fix applied: merged the two new
allowlist-violation integration tests in `codex-client.test.ts` into
one (the fixture raises both a network-touching command and an
outside-worktree file-change request within the same turn), keeping
that file at 7 tests; confirmed clean across 10 consecutive isolated
runs and 4 consecutive full-suite runs afterward. Lesson for future
W3-RUNNER stories: prefer covering multiple assertions per
subprocess-spawning integration test over adding more such tests to an
already-large harness-client test file; push additional coverage into
the adapter's own zero-subprocess unit tests (`allowlist.test.ts`)
where the property under test doesn't require a live protocol
round-trip.

## 3. What the spec leaves out that terafactory does not add here

Per the spec's own non-goals (§2.2) — a rich UI, a general-purpose
workflow engine, a mandated sandbox posture — terafactory's floor
(`design.md` §13), pack platform (`design.md` §12) and certificate
protocol (`design.md` §9.5) are built entirely outside the orchestrator
core this document scopes. They consume the orchestrator's event stream
(`design.md` §8) but are not part of Symphony conformance.

## 4. Parity proof

`tests/fixtures/contracts/unit-transitions/symphony-parity.json` lists
the seeded tracker tickets and their expected terminal state. Full V1
exit evidence item 3 (`docs/terafactory-reset-prd.md` §10.6) requires
running these same tickets through both the Elixir reference and
terafactory's TypeScript implementation and confirming identical
outcomes; that run is committed under `examples/demo-spec/runs/<date>/`
once workstream W3 lands (this document freezes the choices W3 builds
against, it does not itself run the parity test).
