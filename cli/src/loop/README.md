# cli/src/loop — the factory loop (workstream W3)

This directory will hold terafactory's TypeScript implementation of the
OpenAI Symphony service specification (`openai/symphony` `SPEC.md`
§7–§15): orchestration state machine, polling and reconciliation, workspace
management, agent runner (Codex app-server and ACP clients), tracker
integration, prompt construction from `WORKFLOW.md`, observability and the
failure model. Design of record: `docs/design.md` §3 (the loop), §7, §8,
§11, and the freeze checklist in §15 row 0.

What is shipped (each module names its workstream ID and design §):

- `orchestrator.ts` (`terafactory run --once`, `cli/src/cli/run.ts`) — one
  pass of the loop: tracker poll → idempotent intake → worktree on
  `tera/<key>` → prompt → `dispatchFrontier` + `runUnitUntilMerged` →
  status write-back (`cli/src/services/writeback.ts`) → learn. Account-free with `tracker: none` (kanban.md); any other tracker via
  `shell-tracker.ts`.
- `state-machine.ts`, `run-registry.ts`, `event-log.ts` — unit/run state
  as a projection of the append-only event log (§7).
- `workflow.ts`, `tracker.ts`, `kanban-tracker.ts`, `poll.ts`,
  `workspace.ts`, `stop.ts`, `recovery.ts` — WORKFLOW.md, intake polling,
  workspaces, stop and typed recovery.
- `prompt.ts` — the per-attempt planning context the agent works from
  (WORKFLOW.md, ticket, linked spec, AGENTS.md, lessons; §3.2 step 3).
- `shell-tracker.ts` — GitHub/Jira/Linear/custom tickets assigned to
  `factory.assignee` (on GitHub, carrying the `terafactory` label; ADR-100),
  through `tera_tracker_list_assigned` (FR-INTAKE-02).
- `decompose.ts` — the decomposition station: validates the unit plan of a
  ticket an attempt showed too big (a ticket is built whole first, ADR-095)
  and creates its child tickets and blocker links.
- `plan-graph.ts` — the deterministic dependency/conflict graph (FR-PLAN-03).
- `traceability.ts` — the AC-to-check traceability audit (FR-PLAN-02).
- `publish.ts`, `checks.ts`, `run-until-merged.ts` — push + PR through
  `tera_git_*`, CI polling and the per-unit attempt loop (§3.2). It enters
  from the unit's current state (`queued`, `planned` or `building`).
- `merge-queue.ts` — the merge queue (§11.5): `local` mode rebases onto a
  pinned base, invalidates and reruns stale evidence, certifies through the
  W2 certifier port, lease-pushes the certified revision and merges only
  that head; `host` mode enqueues into the git host's merge queue.
- `scheduler.ts` (pure frontier and admission) and `dispatch.ts`
  (`dispatchFrontier`: concurrent dispatch under WIP, `max_concurrent`
  and the run budget; §11.3–§11.4), with the ledger in
  `cli/src/runtime/budget.ts` and the account-free `none` client in
  `cli/src/harness/none-client.ts` (a no-op test client, not a third
  protocol).
