# Runner interface contract

Frozen under `W1-CONTRACT-012`. Implemented by `W3`/`W7`. Design:
`docs/design.md` §11.7 (FR-RUNNER-01..02, ADR-057).

Symphony's workspace manager assumes a local filesystem. A **runner**
generalizes that: it provides the workspace and executes the agent
session; the orchestrator, tracker and git steps always stay where
the loop itself runs, regardless of which runner a unit is on.

## Interface

```ts
interface Runner {
  prepare(unit: Unit, base: string): Promise<WorkspaceRef>;       // runs after_create/before_run hooks
  run(session: HarnessSession, limits: RunnerLimits): AsyncIterable<HarnessEvent>;  // returns exit record + provenance inputs on completion
  collect(workspace: WorkspaceRef): Promise<{ diff: string; branchState: BranchState }>;
  cancel(session: SessionId): Promise<void>;
  destroy(workspace: WorkspaceRef): Promise<void>;
}
```

- `WorkspaceRef` is a path for `local`, or a remote id (container id,
  Actions run id, pod/task id) for every other kind — never a bare
  string with implementation-specific meaning left ambiguous to the
  caller; the kind is always recorded alongside the id
  (`vocabulary.schema.yaml#/$defs/runner_kind`).
- `run` streams the same normalized event vocabulary as the harness
  client (`cli/src/harness/CONTRACT.md`); the runner does not
  reinterpret or filter these events, it only transports them.
- The exit record and provenance inputs `run` produces feed directly
  into the session provenance record (`factory/schema/contracts/provenance.schema.yaml`,
  §9.10) — `runner.kind`, `image_digest` and `environment_id` are
  populated from what `prepare`/`run` actually used, never guessed
  after the fact.
- A runner whose sessions may run as another user than the loop's (the
  docker runner's root session in a gVisor or VM sandbox)
  provides `reclaim(workspace, path?)`: it hands every file the session
  made back to the loop's user, and the loop calls it as each session
  ends, before it reads, commits or removes the session's files.
  `destroy` hands back first too. `installedPackages(workspace)` names
  the system packages the unit's last session installed.
- A runner whose sessions run in a sandbox provides `agentHome(workspace,
  role?)`: the session's home on this host and as the sandbox sees it.
  The loop puts what a session reads, but must never find in the
  checkout, there before the session starts, such as a graph an
  extension indexed.
- `destroy` always runs, including on failure or cancel (principle
  E.4, `trap`-equivalent cleanup); the workspace never outlives the
  session it was prepared for except by explicit operator retention.

## Implementations (`runner.kind`)

| Runner | Workspace | Isolation |
|---|---|---|
| `local` | `git worktree` (§11.2) | none: process group, permission tiers, allowlist (development) |
| `docker` | container with the repo mounted or cloned, read-only mirrored deps | container, or gVisor under `runsc` (the hosted platform); no host secrets; egress proxy |
| `github-actions` | ephemeral job installing the pinned CLI and agent | VM per job, least-privilege token scoped to `tera/<unit>`; built, not offered (ADR-096) |
| `kubernetes` / `fargate` | job or task from a pinned image | pod (non-root, seccomp) or Fargate micro-VM, network policy; Fargate not yet proven against AWS |

The isolation level (`none`, `container`, `gvisor`, `vm`) is derived from the
runner and its container runtime (`isolation.ts`), recorded in provenance,
and decides the agent's mode: per-call tiers at `none`, full strength inside
any sandbox (ADR-092). Every runner is a backend terafactory operates; none
runs on a customer's machines (ADR-096).

Selection: `factory.runner` (default) and `runner.by_ticket_class`
(override), with `runner.max_concurrent` capping concurrency per
runner kind (`agentic.config.yaml`).

## Rules every implementation must satisfy

1. Secrets reach a remote runner only through the secrets adapter
   reference, never as values (principle B) — a runner that cannot
   express this without embedding a secret value refuses to start.
2. Branch scope is always the unit's own branch; a runner never
   checks out or mutates another unit's branch.
3. The workspace is destroyed after the session; only the provenance
   record and the collected diff survive.
4. A runner that cannot honour a required sandbox limit HALTs with
   `runner_policy_unsupported` (`factory/guardrails.md` §3) — never a
   silent downgrade to a weaker isolation level.

## Conformance

A runner conformance suite (§15 row 12) runs the same fixture unit
through every shipped runner kind and asserts an identical collected
diff and an identical provenance shape (differing only in `runner.kind`
and its kind-specific fields).
