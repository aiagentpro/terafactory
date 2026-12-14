# seeded-failures — the negative corpus

Each directory is an account-free project (`tracker: none`, `git_host:
none`) whose one ticket must HALT, or fail certification, for exactly the
reason it seeds (PRD NFR-INSTALL-01, design.md §6.4). `expected.yaml`
names the outcome: `halt` is the unit's typed HALT code (absent when the
unit itself completes), `halt_log` the halt-log `failure_mode`s the run
must record, and `agent` the seeded agent the corpus runner copies to
`.seeded/` (`WORKFLOW.md` `agent.command` launches it in the worktree).

`tests/examples/seeded-failures.test.ts` runs every fixture through
`terafactory run --once` (in-process) from a fresh git repository.

| Fixture | Seeded reason | Outcome |
|---|---|---|
| `template-error/` | `WORKFLOW.md` references an unknown variable | HALT `input_invalid` |
| `budget-exhausted/` | run token budget of zero | HALT `budget_exceeded` |
| `attempts-exhausted/` | the agent fails every turn | HALT `attempts_exhausted` |
| `forbidden-command/` | the agent asks for a network command and an outside-worktree write | `forbidden_command` audited twice, both declined |
| `harness-unavailable/` | the agent binary does not exist | HALT `harness_unavailable` |

The cases that fail *certification* rather than halting (missing evidence,
an absent gate, a stale subject or policy, expiry, a tampered hash or blob)
are the certifier's own negative corpus, run through the real certifier by
`tests/certify/negative-corpus.test.ts`: zero false CERTIFIED.
