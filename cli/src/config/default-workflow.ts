// The WORKFLOW.md a project starts from: written by init into a repository,
// and kept by the platform for a hosted project that has none of its own
// (ADR-090). The body is terafactory's standard work.

export const WORKFLOW_MD = `---
# Symphony WORKFLOW.md written by terafactory init. The body below the closing
# line is the instruction every coding agent gets: {{ standard_work }} is
# terafactory's current standard work; add what is particular to this
# repository after it.
# The agent is factory.harness in agentic.config.yaml: codex uses its own
# \`codex app-server\`, opencode and kimi-code their own \`opencode acp\`
# and \`kimi acp\`, and claude-code the ACP adapter version terafactory
# ships with; name one under agent.commands only to hold another.
agent:
  read_timeout_ms: 120000    # npx fetches the adapter on first use
tracker:
  path: kanban.md            # read when agentic.config.yaml has tracker: none
  active_states: [Ready]
  terminal_states: [Done]
  backlog_states: [Backlog]
---
{{ standard_work }}
`;
