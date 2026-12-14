# Harness client contract

Frozen under `W1-CONTRACT-005`. Implemented by `W3`. Design:
`docs/design.md` §11.1, §16.9 (Symphony §10, ADR-054).

The harness client is how the factory writes code. It is **not** a
`tera_*` shell adapter like tracker/git/deploy/observability — a shell
round-trip per turn cannot carry a long-lived, streaming agent session,
so this is an in-process TypeScript module speaking a session protocol
to the agent over stdio. One versioned `HarnessClient` interface, two
protocol implementations, non-interactive only.

## Interface

```ts
interface HarnessClient {
  run(unitId: string, worktree: string, promptPath: string, policyDigest: string): Promise<HarnessResult>;
  resume(sessionId: string, promptPath: string): Promise<HarnessResult>;
  stop(sessionId: string): Promise<void>;
  events(sessionId: string): AsyncIterable<HarnessEvent>;
}
```

- `run` and `resume` return the same result shape, frozen at
  `factory/schema/contracts/harness-result.schema.yaml`.
- `stop` terminates the whole process tree (never just the parent
  process) and resolves once no descendant remains.
- `events` yields the normalized event stream as the session runs
  (translated hook/turn events); the runtime also persists this stream
  to `.terafactory/runtime/events.jsonl` per the envelope contract
  (`factory/schema/contracts/events/envelope.schema.yaml`).
- A failure inside any method rejects with the standard error envelope
  (`factory/schema/contracts/error.schema.yaml`), never a bare Error
  with an unstructured message.

## Implementations (`agent.protocol` in `WORKFLOW.md` front matter)

| Protocol | Agents | Transport |
|---|---|---|
| `codex-app-server` | Codex | Codex app-server JSON-RPC over stdio |
| `acp` | Claude Code (via its ACP adapter), Cline, OpenCode, Kimi Code, DeepSeek Harness | Agent Client Protocol over stdio |

No per-vendor shell adapters (ADR-054). Cloning an open-source harness
(DeepSeek Harness, Kimi Code, OpenCode) is rejected — they are agents
the factory drives, not the factory. `claude -p --output-format json`
one-shot mode is a last-resort fallback only where no protocol client
is available. The in-repo headless driver (`cli/src/llm/driver.ts`)
remains a fallback for artifact-only phases and is never the autonomy
story (ADR-037) — it does not implement this interface.

## Rules every implementation must satisfy

(FR-EXEC-01..03, NFR-CONTROL-01, NFR-SECURITY-01/03)

1. Launches the agent's non-interactive mode inside the unit's
   dedicated worktree and process tree. Never a PTY or an interactive
   TUI.
2. With no sandbox (isolation `none`, the `local` runner), translates
   `factory.allowed_commands`, path and network limits into the agent's
   own restriction mechanism (allowed/disallowed tools, sandbox mode,
   command-permission environment). Never passes a bypass-all flag there;
   a policy it cannot express is a typed HALT (`harness_policy_unsupported`),
   not a silent widening. Inside a sandbox the runner enforces (isolation
   `container`, `gvisor` or `vm`, decided from the runner, never from the
   agent), the agent runs its own autonomous mode: Claude Code in
   `bypassPermissions`, Codex with `externalSandbox` and approval `never`;
   the sandbox and its egress proxy are the boundary (ADR-092,
   `cli/src/harness/permission-tier.ts`).
3. Emits the agent's hook or event stream, normalized to the event
   vocabulary, with the run's `TERA_TRACE_ID`. Hook configuration is
   generated under `.terafactory/runtime/hooks/<agent>/<unit>/` and
   passed by flag; nothing is written into the consumer's `.claude/`,
   `.codex/` or similar (hard rule, see root `CLAUDE.md`).
4. Redacts secrets from transcripts and final messages before
   persistence (`NFR-SECURITY-01`); times out per
   `factory.timeout_minutes` and kills the whole descendant tree on
   stop or timeout.
5. Never instructs the agent to commit, push, or open a PR. The
   worktree diff is the output; the loop commits it (ADR-062) and
   `tera_git_*` does the rest.

## Conformance

The common harness conformance suite (Full V1 exit evidence item 3)
runs the same fixture unit through every shipped client and asserts
identical `HarnessResult` shape and identical event-envelope framing
regardless of protocol.
