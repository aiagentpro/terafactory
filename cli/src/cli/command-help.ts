// A help text for each command that has none of its own, so
// `terafactory <command> --help` explains and never performs the command.

export const COMMAND_HELP: Readonly<Record<string, string>> = {
  init: `terafactory init — write the project files, nothing else

  terafactory init [--name <name>] [--force]

Writes agentic.config.yaml, WORKFLOW.md, AGENTS.md, AGENTS.memory.md,
.env.example.tera and .gitignore entries. An existing AGENTS.md is never
edited: the block to add is printed instead. --name defaults to the directory's
name; --force overwrites an existing agentic.config.yaml.
\`terafactory install\` does this and installs the skill frameworks too.
`,
  doctor: `terafactory doctor — check the setup

  terafactory doctor

Prints each check as ✓ or ✗ with what to fix, then how many failed and the
first fix to make. Exit 0 when every required check passes, 1 otherwise.
`,
  status: `terafactory status — the floor's state in the terminal

  terafactory status

Prints the units by station, what was certified in the last 24 hours and what
it cost, and the recent halts with the recovery to take.
`,
  floor: `terafactory floor — serve the floor

  terafactory floor [--bind host:port] [--tls cert.pem,key.pem] [--behind-proxy]
                    [--public-url url] [--no-open]

Serves the floor (default http://127.0.0.1:7433) and opens it in the browser
unless --no-open. A repository not set up yet opens on its setup screen.
Beyond loopback it needs single sign-on and --tls or --behind-proxy.
`,
  stop: `terafactory stop — stop one unit or the line

  terafactory stop <unit> [--reason <text>]
  terafactory stop --line
`,
  recover: `terafactory recover — take the recovery a stop names

  terafactory recover <unit> <action> [--commit <sha>]
  terafactory recover --line

Actions: resume, repair_environment, correct_input, change_policy, supersede_revision.
\`terafactory status\` lists the stops and which action each names.
`,
  add: `terafactory add — add work to kanban.md

  terafactory add "<what to build>"
`,
};
