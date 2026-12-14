---
# Symphony WORKFLOW.md for the account-free reference project
# {{ standard_work }} below is terafactory's current standard work;
# what follows it is particular to this repository.
# (terafactory design.md §3.2, §6.4). tracker: none reads kanban.md.
# The agent is factory.harness in agentic.config.yaml: codex uses its own
# `codex app-server`; claude-code the ACP adapter terafactory ships with.
agent:
  read_timeout_ms: 120000
tracker:
  path: kanban.md
  active_states: [Ready]
  terminal_states: [Done]
  # Tickets waiting here show on the floor's Backlog; drag one onto Planned to start it.
  backlog_states: [Backlog]
  # The ticket's own status follows the unit: a certified change's card moves to Done.
  status_map: { certified: Done }
---
{{ standard_work }}
