# Quickstart

From an install to a first certified change on your own machine, then your
own project, then the same on a Docker Team Server. Terafactory is software you run yourself:
nothing here needs an account with terafactory.

## The one-minute version

```bash
npm ci && npm run demo
```

This runs the real loop on the reference project with a scripted stand-in for
the agent: no account, no key, no model spend. The first attempt passes its own
tests and is refused by the inspector's hidden ones; the second ends at a signed
certificate. The demo then edits the certificate and a piece of evidence and shows
verification refuse both. Part 1 below does the same with your own agent.

## Before you start

- Node 20.6 or newer, npm and git.
- A coding agent you are signed in to: Claude Code (run over its ACP
  adapter, fetched by `npx`) or Codex (`codex app-server`). The agent runs
  on its own sign-in (`claude auth login`, `codex login`) or an optional key of
  yours; Terafactory never signs in for you, and resells no model usage. A
  missing sign-in shows in Settings and `terafactory doctor` with the vendor's
  own command. See `credentials.md`.
- Docker, only for the Team Server in Part 3.

## Part 1: run the reference project locally

### 1. Install the engine

```bash
npm install -g terafactory
terafactory --help
```

Without a global install (no permission to write where npm's global
packages go, or a second version beside the first), install into a prefix
you own and put its `bin` on your `PATH`:

```bash
npm install -g --prefix ~/.terafactory terafactory
export PATH="$HOME/.terafactory/bin:$PATH"
terafactory --help
```

`npm install --prefix <dir> terafactory` without `-g` also works; the command
is then `<dir>/node_modules/.bin/terafactory`.

#### Build from source

To work on Terafactory itself, or to run a commit that is not released, build
the package from a clone:

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci
npm run build:floor:open                # the floor's browser bundle
npm pack --ignore-scripts               # writes terafactory-<version>.tgz
npm install -g ./terafactory-*.tgz
```

`npm link` from the checkout works instead of installing the tarball. Read
`CONTRIBUTING.md` first.

### 2. Copy the reference project into its own repository

`examples/demo-spec` is a small TypeScript project with three described
tickets and rules that every change must pass install, type check and
tests. It needs no tracker or git host (`tracker: none`, `git_host: none`).

```bash
cp -r "$(npm root -g)/terafactory/examples/demo-spec" ~/tera-demo && cd ~/tera-demo
# built from source: cp -r examples/demo-spec ~/tera-demo
git init -q -b main && git add -A && git commit -qm "reference project"
```

Choose the agent: set `factory.harness` to `claude-code` or `codex` in
`agentic.config.yaml` and commit. With the committed default, `none`, the
loop runs but builds nothing.

### 3. Turn signing on

```bash
terafactory signing init --commit       # key outside the repository, public key in the keyring
terafactory signing status              # "New certificates will be signed."
terafactory doctor                      # checks the project and the agent
```

### 4. Run the line

```bash
terafactory run                         # the floor at http://127.0.0.1:7433 and the line behind it; sign in as operator
```

In a terminal, `terafactory run` opens the floor in the browser and starts the
line (a pass every 30 seconds) once an agent is chosen; Ctrl-C stops both. On a
repository that is not set up it opens the setup screen first. Drag DEMO-2 from
Backlog onto Planned (DEMO-1 is already Ready). `terafactory floor` serves the
floor alone, and `terafactory run --no-ui` or `--once` is the loop without it;
with no terminal (CI, a script) `run` is always the loop alone.

Per ticket, the loop makes a worktree on branch `tera/<ticket>`, the agent
reads `WORKFLOW.md`, `AGENTS.md` and the ticket and writes code and tests,
and the loop runs the project's install, type check and tests, feeds any
failure back to the agent, certifies and signs the result and merges it into
`main`. A ticket takes a few minutes with a real agent.

### 5. Verify the certificate

```bash
CERT=$(ls .terafactory/certificates/*/*.json | grep -v intoto | head -1)
terafactory certify verify "$CERT" --policy-ref main    # VERIFIED, signed by <key>
terafactory audit verify                                # every event chain intact
```

Change the value of `signature.sig` in a copy of the certificate (the first
character, say; keep every key as it is) and `certify verify` reports
`signature_invalid`; the demo project's README shows the exact commands.
Adding or removing a key reports a malformed certificate instead. Verification needs only the certificate and the
keyring, so anyone can repeat it without terafactory.

## Part 2: your own project

### A new project from a brief

In an empty repository (a first commit is enough; it must hold no code, only
files such as a README or licence), run `terafactory` and open the floor.
A repository that is not set up opens on its setup screen: choose the agent,
then **Describe the product**. Say what the product is for, who uses it and
what it must do (at least 40 characters). The project's agent reads it and
writes a plan, a backlog of stories whose first is a walking skeleton, and
nothing is built until a person approves the plan.

Describe the product is offered only while the repository has no code (docs
and Terafactory's own files do not count) or when the project was started
from an idea. A repository that has code takes work through **Add work**, its
Backlog, or a ticket in its tracker instead. The equivalents outside the
browser:

- `terafactory add "<what to build>"` adds a card to `kanban.md` when the
  tracker is `none`;
- the floor's own route, `POST /api/actions/describe-product` with
  `{"description": "..."}`, for a signed-in person who may enter work.

The plan waits for an agent: while `factory.harness` is `none`, the floor
says so and the plan is queued.

### Say what must pass: checks and required gates

A new project starts with no checks, `project.commands: {}` and
`certify.required_gates: []`. Until you declare some, a certificate proves
only that the inspector's tests for the ticket's criteria passed and that no
test was removed; it does not prove the project builds, tests or lints, and
it says so (`project_checks: none_required`). `terafactory status`,
`terafactory doctor` and Settings on the floor each print the same notice
with its fix.

Once the walking skeleton has merged and the repository has code, give the
project its checks one of two ways.

By setup, which finds the commands the project runs and proves them in a
sandbox:

```bash
terafactory bootstrap run --write     # proves build and tests, writes the recipe
terafactory bootstrap findings        # a no_checks finding offers the commands as checks
terafactory bootstrap apply <id>      # writes project.commands and certify.required_gates
```

Or by hand in `agentic.config.yaml`: name each check under
`project.commands`, and require it as `command.<name>`:

```yaml
project:
  commands:
    test_unit: "npm test"
    lint: "npm run lint"
certify:
  required_gates: [command.test_unit, command.lint]
```

A check passes when its command exits 0. From then on a change that fails one
is not certified, and the failure goes back to the agent for its next attempt.
See [packs.md](packs.md) to add rules a command cannot express.

### An existing project

Run `terafactory` in the repository and set it up on the floor, or
`terafactory install` for the project files only. Then prove the project:

```bash
terafactory bootstrap run             # run the build and tests, repair the recipe, record the baseline
terafactory bootstrap findings        # what could not be fixed, with fixes
terafactory bootstrap apply <id>      # apply a finding's fix
```

`run` is the default subcommand. It runs the project's own commands on this
machine; add `--require-sandbox` to refuse that, `--no-repair` to ask no
agent, and `--write` to commit the proven recipe. Each change `--write` or
`apply` makes to `agentic.config.yaml` is committed, and where depends on the
repository: with a remote it goes on a new `tera/policy-<time>` branch for
you to review and merge (certification reads policy from the default branch,
never from a change under test); with no remote it goes straight onto the
default branch. The command prints which. It needs the default branch (or an
open policy branch) checked out, and refuses otherwise.

Three things to know before the first ticket:

- **`--policy-ref` is the repository's default branch.** Certification reads
  policy and the signing keyring from a trusted ref, never from the change under
  test, so `terafactory certify verify <file> --policy-ref main` (or `master`,
  whichever your default branch is called) must name that branch. Any other
  ref reads whatever policy and keyring it holds, which is not what the
  certifier used, so a good certificate can fail to verify, or verify against a
  policy nobody reviewed. Left out, the flag defaults to the remote's default
  branch; in a repository with no remote, name it.
- **Bootstrap installs dependencies in its own worktree, not in your checkout.**
  `terafactory bootstrap run` proves the project in a throwaway worktree of the
  default branch and removes it afterwards; nothing it installs lands in the
  folder you are standing in. To run the project's tests there yourself,
  install its dependencies there (`npm ci`, `pip install -r requirements.txt`
  in your own virtual environment, `bundle install`, ...) as you normally would.
  Python installs that bootstrap and the local runner make themselves go into a
  virtual environment kept outside the checkout, never the machine's own Python.
- **Signing comes before the first ticket.** Turn it on with
  `terafactory signing init --commit` so the first certificate is signed and
  `terafactory certify verify` can say `VERIFIED`; a certificate made before
  that is unsigned and reports `NOT VERIFIED`. The private key stays outside the
  repository; the public key goes into `.terafactory-keyring.json` on the
  default branch, which is where verification reads it from.

`factory.max_concurrent` (default 5) is how many tickets build at once: set it
to 1 on a small machine.

A criterion may name the test that proves it, `(check: command.test_unit::<test
name>)`, when the check writes a per-test report: `report: { format, path }` on
the check, with `junit-xml`, `tap`, `json-test-reporter` or `go-test` (the
output of `go test -v`, kept with `set -o pipefail && go test -v ./... 2>&1 | tee
<file>`). The path may be a glob, read as every file it matches, for a build
that writes one file per test class (Maven's `**/target/surefire-reports/TEST-*.xml`,
Gradle's `**/build/test-results/test/TEST-*.xml`). Setup writes these for Python,
Node, Go, Maven and Gradle projects; without a report a criterion is judged by
its whole check, or `criterion_no_test_report` leaves it not assessed.

On the local runner `bootstrap run` runs the project's install and tests on this
machine, so the toolchain the project needs (its Java, Ruby, Python, Go or Node
version, Maven) must be installed here. Bootstrap compares each runtime with the
version the project states and checks that the programs its commands call exist;
a mismatch is a `toolchain_mismatch` finding whose fix is to install the tool or
use a sandbox. No repair can fix a missing program on a host, so none is tried.

`terafactory install` and `terafactory init` write `agentic.config.yaml`,
`WORKFLOW.md`, `AGENTS.memory.md`, `.env.example.tera` and `.gitignore` entries,
and create `AGENTS.md` only when there is none. An `AGENTS.md` you already have
is never edited: the block Terafactory would add is printed for you to paste.
Neither makes a `renovate.json` or an empty decisions folder under `docs`.

Known limits for existing projects (see the README's tested stacks): a project
whose test runner writes no per-test report (Ruby's minitest, Node's ava) is
judged by its whole check, and a criterion that names a single test of it comes
back not assessed.

### When a ticket stops

A stop names one recovery. `terafactory status` lists the recent stops, and
`terafactory recover <unit> <action>` takes the one the stop names:

| Action | After |
|---|---|
| `resume` | the cause passed: an agent's limit reset, a person's stop, a unit left unfinished |
| `repair_environment` | the environment is fixed; `terafactory doctor` passes |
| `correct_input` | the ticket was edited |
| `change_policy` | a check, gate or limit was changed |
| `supersede_revision --commit <sha>` | a newer revision replaces the one under test |

A recovery is refused until the change it needs has happened, and a unit that
is still in progress is not stopped: stop it first (`terafactory stop <unit>`),
or wait for its pass to finish. `terafactory recover --line` resumes every
unit a person stopped. Reasons are in [troubleshooting.md](troubleshooting.md).

`kanban.md` is the account-free tracker: the line moves its cards as units
progress, so it shows as modified in a checkout with no git host. The
generated `project-context.md` is ignored along with `AGENTS.memory.md`.

## Part 3: the Team Server in Docker

One container runs the floor and the line for a team, with every agent
CLI installed in it and everything it keeps on the `terafactory-data`
volume. There is no published image: you build it from this repository.

```bash
npm ci
npm run image:build                     # builds terafactory-server:local (several GB, a few minutes)
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)   # keep it; it encrypts the agent credentials you save
cd factory/server
docker compose -f compose.yaml -f compose.local.yaml up -d
docker compose logs terafactory | grep "setup code"
```

Open `http://localhost:7433`, sign in with the setup code the log prints
and follow **Set up this server**: sign-in for the team, a repository, and
the agent credentials under **Connections**. Stop it with
`docker compose -f compose.yaml -f compose.local.yaml down`; add `-v` to
delete its data volume too.

`compose.local.yaml` publishes the floor on this machine only, over plain
http. For a team on a VM, a domain and TLS, see
[team-server.md](team-server.md).

Something wrong? [troubleshooting.md](troubleshooting.md). A word you do
not know? [concepts.md](concepts.md).
