# Troubleshooting

A stopped ticket shows its reason and the one recovery that applies on the floor's andon lane; press the recovery there. A project's **Environment** page shows what setup proved about building and testing it, and what it could not fix.

## Setting up

| Symptom | Fix |
|---|---|
| An agent is greyed out | Its key is not saved: save it under Connections, Agent credentials |
| Nothing is built and no error shows | No agent is chosen: choose one in Settings |
| Setup shows "no tracker yet" and no tickets arrive | No tracker is connected: connect one under Connections |
| Setup could not build or test the project | The Environment page lists what failed; apply a finding, raise it as a story or dismiss it |

## Credentials

| Symptom | Fix |
|---|---|
| **Test connection** says a tracker or git host does not accept the credentials | The value is set but wrong or lacks permission; [credentials.md](credentials.md) lists what each may do |
| Jira lookup finds no project | The account has no Browse permission on it |
| Tickets are not picked up | They are not sent to the factory, or not in an active status. On Jira and Linear a ticket is assigned to the factory's account; on GitHub it carries the `terafactory` label. See [connect-a-tracker.md](connect-a-tracker.md) |
| GitHub Issues fails | The company's GitHub App must hold the Issues permission: see [connect-a-tracker.md](connect-a-tracker.md) |

## A ticket stops

Each stop names one recovery: `resume`, `repair_environment`, `correct_input`, `change_policy` or `supersede_revision`. Repeating it with nothing changed is refused.

| Reason | What it means | Usual recovery |
|---|---|---|
| `attempts_exhausted` | Max attempts reached without a merge; only rounds where the change was at fault count | `correct_input` or `change_policy` |
| `no_change` | The last attempt changed no file | `correct_input` |
| `no_progress` | A retry changed nothing, so the same checks would fail | `correct_input` |
| `agent_limit` | The agent's account refused work (plan limit, not signed in) | `resume` once it has budget |
| `harness_unavailable` | The agent cannot start | `repair_environment` |
| `budget_exceeded` | A spend or time limit | `change_policy` |
| `baseline_failing` | A required check fails the same way on the base | Fix the base, or file the fix from the ticket |
| `environment_unavailable` | A service a check needs does not answer | `repair_environment` |
| `checks_unavailable` | Required checks cannot be read from the git host | `repair_environment` |
| `not_certified` | The certifier's verdict was not CERTIFIED | Read the report; `correct_input` |
| `secret_detected` | A secret was found; nothing is pushed | `repair_environment` after removing it |
| `operator_stop` | A person stopped it | `resume` |

The full list, with every code, is in `factory/guardrails.md` section 3.

## Problems seen on existing projects

These came up in real runs on Node, Python, Go, Java, Ruby and mixed repositories.

| Symptom | Cause and fix |
|---|---|
| Bootstrap fails with `command not found` for `mvn`, `bundle`, `go`, `java`, or a `toolchain_mismatch` finding names a runtime | The proof ran on this machine and the project's toolchain is not installed, or is older than the version the project states. Install it (a version manager such as nvm, pyenv, rbenv or sdkman does it without touching the system's), or run the checks in a sandbox (`runner.checks_container`). No repair is tried for it: a package or image does nothing on a host |
| `node: bad option: --experimental-strip-types` (or `--disable-warning`) | The machine's Node is older than the runner needs for a TypeScript project that tests with `node --test` (22.6 or newer). Use Node 22, or a project whose tests run through its own runner |
| `terafactory certify verify` says `NOT VERIFIED` | The certificate is unsigned: signing was off when it was made. Run `terafactory signing init --commit` before the first ticket; older certificates stay unsigned |
| Verify fails or reads another policy | `--policy-ref` is not the repository's default branch. Name `main` or `master`, whichever is the default |
| A ticket in one folder of a monorepo halts `baseline_failing` | The base failed the same way before the change. A check's own install runs first for its workspace; if it still fails, the base is red: read `terafactory bootstrap findings` for the failing step and fix the base |
| The project's tests fail in your own checkout though bootstrap passed | Bootstrap installs in a throwaway worktree, never in your checkout. Install the dependencies in your checkout yourself |
| A criterion's hidden test is `INCONCLUSIVE` with `passes_on_base` | The criterion says something stays as it is ("unchanged", "still works as before") and the inspector's test already passes before the change. Such a test is a keep: the inspector lists its criterion id in `holdout/keeps.json`, and it must hold before and after. An unlisted passing test proves nothing and stays `INCONCLUSIVE` |
| A ticket stops `agent_signin`, or the agent cannot start | The agent's own sign-in is missing or refused: on a local run sign in with its tool (`claude auth login`, `codex login`) and `terafactory recover <unit> resume`; on a Team Server save the agent's credential on Connections ([credentials](credentials.md)) |

## Settings and sign-in

| Symptom | Fix |
|---|---|
| A setting is refused | An organization minimum holds it; an Admin changes the minimum |
| You cannot see a page or a control | Your role does not allow it; an Admin changes roles under the organization's people |
