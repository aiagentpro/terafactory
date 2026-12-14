# Agents at full strength inside the sandbox: real-agent proof

Run on 2026-10-12 for AC7 (ADR-092) with
`tests/integration/full-strength-agents.test.ts`
(`TERA_FULL_STRENGTH=1`, `TERA_FULL_STRENGTH_IMAGE=<server image id>`), on a
developer's Mac with Docker Desktop (runtime `runc`, isolation `container`),
the server image built from `dev` at 9c9336f with its pinned agents. The
reference unit ran through `terafactory run --once` on the docker
runner: the agent's own process in the container, on the unit's internal
network behind the egress proxy (`*`), its key saved as Settings saves it.

| Agent | Outcome | Full strength shown by |
|---|---|---|
| Codex (app-server, `codex app-server`) | verifying, the reference tests green on its branch, CERTIFIED | provenance `agent_settings: repository`, `runner.isolation: container`; no request refused |
| OpenCode (ACP, `opencode acp`, `ollama-cloud/glm-5.3-flash`) | verifying, tests green, CERTIFIED | the same; OpenCode offers no mode of its own for working without asking, so every request it sent was allowed |
| Claude Code (ACP, `claude-agent-acp`) | verifying, tests green, CERTIFIED (rerun later on 2026-10-12 with a valid key; the first run's key was a placeholder and stopped `agent_limit`) | the session switched to `bypassPermissions` before the prompt (the builder's and, in the first run, the inspector's); provenance `agent_settings: repository`, `runner.isolation: container`; no request refused |

The inspector was off for these runs (the reference unit has no criteria,
and criteria an inspector drafts wait for a person, ADR-083); the
inspector's session in the unit's sandbox was seen starting at full strength
in the first Claude Code run.
