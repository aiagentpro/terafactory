# CLI reference

These are the commands of terafactory's engine: the hosted service runs them, and so do the people who operate and develop terafactory. Customers install nothing and run none of them (ADR-096); everything a customer does is on the floor.

`terafactory` with no command opens the floor. `terafactory <command> --help` prints a command's own help. Exit codes: 0 success, 1 cannot run or a check failed, 2 not in a repository, 3 a ticket stopped (`run --once`), 64 usage.

| Command | What it does |
|---|---|
| *(none)* | Serves the floor at `http://127.0.0.1:7433` and opens it; a repository not set up opens on its setup screen |
| `floor [--bind host:port] [--tls cert,key] [--behind-proxy] [--public-url url] [--no-open]` | Serves the floor. Beyond loopback it needs single sign-on and TLS or a proxy |
| `install [--only <framework>]` | Writes the project files and installs skill frameworks. Safe to repeat |
| `init [--name <name>] [--force]` | Writes the project files only |
| `doctor` | Checks the setup, proves tracker and git host credentials with one read-only call each, and names the first fix |
| `status` | Units by station, certified in the last 24 hours, cost, recent stops and the recovery to take |
| `run [--once] [--interval <seconds>]` | The line: a pass over the tracker's ready tickets, once or every interval |
| `add "<what to build>"` | Adds work to `kanban.md` (tracker `none`); with a networked tracker, work is sent from the tracker (assigned to the factory's account on Jira and Linear, labelled `terafactory` on GitHub) |
| `stop <unit> [--reason <text>]`, `stop --line` | Stops one ticket or the line |
| `recover <unit> <action>`, `recover --line` | Takes the recovery a stop names: `resume`, `repair_environment`, `correct_input`, `change_policy`, `supersede_revision` |
| `bootstrap [run\|findings\|raise\|apply\|dismiss]` | Proves the project builds and tests in the sandbox and records the baseline |
| `certify [--subject <commit>] [--policy-ref <ref>] [--publish] [--json]` | Recomputes a revision's verdict from recorded evidence and writes its certificate; exit 0 only when CERTIFIED |
| `certify verify <file> --policy-ref <ref>` | Checks a certificate offline |
| `audit verify [--run <id>]`, `audit export --run <id>`, `audit prune [--apply]` | Verifies the hash-chained trail, exports a run for a SIEM, or removes runs past retention |
| `export --run <id> --audience <role>` / `export verify <file>` | A verifiable report for an audience |
| `signing init` / `signing status` | Turns certificate signing on in one step; says whether new certificates will be signed |
| `telemetry` | Outcomes by ticket class and agent |
| `adapter <category> <function> [args]` | Calls a configured adapter directly |
| `skill <name>` | Resolves an installed skill to its path |
| `run-command <name>` | Runs a named check from `agentic.config.yaml` and returns JSON |
| `upgrade`, `uninstall` | Reinstalls skill frameworks at their pinned versions; removes what install wrote |
| `server`, `platform` | The Team Server and the hosted platform (operators) |

Configuration keys are in `factory/schema/agentic.config.schema.yaml`; credentials in [credentials.md](credentials.md).
