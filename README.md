<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/terafactory-primary.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/brand/terafactory-inverse.svg">
    <img src="docs/brand/terafactory-inverse.svg" alt="Terafactory" width="420">
  </picture>
</h1>

<p align="center"><strong>An autonomous software factory for regulated engineering, run on your own machines.</strong><br>
Don't let your coding agent grade its own homework.</p>

<p align="center">
  <a href="https://github.com/aiagentpro/terafactory/actions/workflows/ci.yml"><img src="https://github.com/aiagentpro/terafactory/actions/workflows/ci.yml/badge.svg?branch=main" alt="ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-blue.svg" alt="Licence: Apache-2.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/version-0.1.0--alpha.4-orange.svg" alt="Version"></a>
  <a href="#status"><img src="https://img.shields.io/badge/status-alpha-orange.svg" alt="Status: alpha"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D20.6-339933.svg" alt="Node >=20.6"></a>
</p>

<p align="center">
  <b>English</b> ·
  <a href="docs/i18n/README.zh-CN.md">简体中文</a> ·
  <a href="docs/i18n/README.ja.md">日本語</a> ·
  <a href="docs/i18n/README.ko.md">한국어</a> ·
  <a href="docs/i18n/README.de.md">Deutsch</a> ·
  <a href="docs/i18n/README.es.md">Español</a> ·
  <a href="docs/i18n/README.pt-BR.md">Português (Brasil)</a>
</p>

Terafactory polls a
tracker (GitHub, Jira or Linear), gives each ticket its own workspace, runs
your coding agent (Claude Code, Codex, OpenCode) in it, publishes the change as a pull
request, and certifies it with evidence: typed gates, independent holdout
tests, a signed certificate and a provenance record for every attempt. A
floor in the browser shows the line, with a view per role.

![One ticket, DEMO-3, on the Terafactory floor: it is planned and built, hidden tests refuse the first attempt, the second passes, it crosses the policy gate to Certified, then the audit trail and the signed certificate are shown](docs/images/ticket-story.gif)

*One ticket from a real run on the reference project (`examples/demo-spec`):
OpenCode builds DEMO-3, hidden tests refuse the first attempt, the second is
certified and merged, and the audit trail and signed certificate show both.
The floor's screens are replayed from the run's event log with the waiting cut
out. DEMO-1 (Claude Code) and DEMO-2 (Codex) were certified in the same run.
Details under [Works with your agent](#works-with-your-agent).*

## Built for regulated engineering

Where a change has to be explained months later, "the agent said the tests
passed" is not a record. Terafactory keeps one for each change it takes through
the loop:

| A reviewer or auditor asks | What you can show |
|---|---|
| What was this change meant to do, and was that checked? | A certificate listing each acceptance criterion and the check or test behind it |
| Did the author test their own work? | Which session built and which inspected, with holdout tests the builder never reads. The label says `self-certified` when independence is not established |
| Which rules applied? | The policy and its digest, read from the default branch, never from the change under test |
| Has the record been altered? | A signature over the certificate and hashes over its evidence and event history, verified offline |
| Who approved or overrode? | Sign-offs by role, operator actions on the record, and two-person baseline exceptions that one person cannot grant alone |
| Where do the records live? | In your repository and on your machines; telemetry is off unless you turn it on ([data inventory](docs/data-inventory.md)) |

Controls of your own are written as [packs](docs/packs.md): each names the
checks and sign-offs that prove it, and the certificate reports it `PROVEN`,
`NOT_PROVEN`, `NOT_ASSESSED` or `NOT_APPLICABLE`.

**What it does not do:** Terafactory is alpha software. It is not validated or
certified against any regulation or standard, ships no regulatory pack in this
edition, and using it does not by itself make a process compliant.
`CERTIFIED` is never production approval.

## Try it in one minute

No account, no API key, no model spend. Needs Node 20.6+ and git.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

It runs the real loop on the reference project. The builder says it is done and
its own tests pass, but the inspector's hidden tests, written from the ticket in
a separate session, refuse the change: a title over 500 characters is accepted.
The second attempt passes, is certified, signed and merged. Then the demo edits
the certificate and a piece of evidence and shows verification refuse both. The
builder and inspector in the demo are a script, mistake included, so it costs
nothing and gives the same result every time; everything around them is the real
thing. For a real agent, see [Quick start](#quick-start).

![npm run demo: hidden tests refuse the first attempt, the second is certified, then tampered evidence is refused](docs/demo.gif)

> **Alpha.** Terafactory is pre-v1 (`0.1.0-alpha.5`). Read [Status](#status)
> and [Known limitations](#known-limitations) for what has been proven
> against real systems and what has not.

## Contents

- [Built for regulated engineering](#built-for-regulated-engineering)
- [Why Terafactory, and when not](#why-terafactory-and-when-not)
- [How it works](#how-it-works)
- [What you get](#what-you-get)
- [Works with your agent](#works-with-your-agent)
- [Quick start](#quick-start)
- [Tested stacks](#tested-stacks)
- [Supported agents, trackers, git hosts and runners](#supported-agents-trackers-git-hosts-and-runners)
- [Guardrails, gates and packs](#guardrails-gates-and-packs)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Known limitations](#known-limitations)
- [Documentation](#documentation) and [How it compares](#how-it-compares)
- [Status](#status) and [Roadmap](#roadmap)
- [More open-source projects](#more-open-source-projects)
- [Community, Contributing, Security and Support](#community)
- [Licensing](#licensing)

## Why Terafactory, and when not

### The problem

Coding agents now write code faster than people can review it, and when a
change lands nobody can say what was checked, by whom, or under which rules.
"The tests passed" is a claim in a chat transcript, not a record. The same
agent that wrote the change also wrote the tests that bless it.

Terafactory keeps the agent's strengths and removes the honour system. The
agent owns the inner loop; Terafactory decides what runs where, what proof a
change must carry, and whether it is certified. `CERTIFIED` is never
production approval, and certification fails closed: missing, stale,
tampered or policy-mismatched evidence is refused.

### Use it when

- Several people or agents change a codebase and you want each change to
  carry a record of what was checked, by whom, under which rules.
- You already have tickets, tests and CI, and want an agent to work tickets
  through them with typed stops instead of an unattended free-for-all.
- You need evidence an auditor or a teammate can check offline: a signed
  certificate and a hash-chained trail, not a chat transcript.

### Do not use it when

- You want a coding agent. Terafactory ships none; it drives yours.
- You want a hosted service with no setup. This edition runs on your
  machine or your server; you build the package from a clone.
- The project has no tests and you will not write any. Certification needs
  checks to run; with none required a certificate says it proves almost
  nothing (`project_checks: none_required`).
- You need a stack the [tested stacks](#tested-stacks) table does not list
  and cannot tolerate a gap in per-test evidence or independent inspection.

## How it works

```mermaid
flowchart LR
  T[Ticket in your tracker] --> W[Workspace per ticket]
  W --> A["Coding agent session<br/>(the builder, from WORKFLOW.md)"]
  A --> P["Push and pull request<br/>through the git adapter"]
  P --> C[Checks and CI]
  I["Inspector's holdout tests<br/>(the builder never sees them)"] --> Z
  C --> Z{"Certifier<br/>fails closed"}
  Z -->|evidence complete| S["Signed certificate<br/>and provenance"]
  S --> M[Merge]
  Z -->|anything missing| X["Typed HALT with<br/>one named recovery"]
  W -.-> E[(Event log)]
  P -.-> E
  Z -.-> E
  M -.-> E
  E --> F["Floor: a view per role"]
```

1. A ticket is sent to the factory: labelled `terafactory` on GitHub,
   assigned to the factory's account on Jira and Linear, or added to
   `kanban.md` when there is no tracker.
2. The line gives it a workspace of its own: a detached git worktree on
   branch `tera/<ticket>`, or a container or pod on a runner.
3. The builder, a session of your agent, changes the code from `WORKFLOW.md`,
   `AGENTS.md` and the ticket. Terafactory ships no agent.
4. The loop publishes through the git adapter, runs the project's checks, and
   feeds any failure back to the same session for the next attempt.
5. An inspector, a separate agent session, writes holdout tests from the
   acceptance criteria. The builder never reads them.
6. The certifier recomputes the verdict from recorded evidence under the
   policy on the default branch, never the policy of the change under test.
7. A certified change gets a signed certificate (an in-toto predicate) and
   merges, unless policy leaves merging to a person. Anything else stops with
   a typed HALT that names its recovery.

### Architecture at a glance

| Part | What it does | Where |
|---|---|---|
| Loop | Polls the tracker, schedules by dependency, runs the builder and inspector sessions, publishes, merges | `cli/src/loop/` |
| Harness clients | Talk to the coding agent over ACP or the Codex app-server, under permission tiers | `cli/src/harness/` |
| Runners | Where a session runs: local worktree, Docker, Kubernetes (Fargate and GitHub Actions built, not claimed) | `cli/src/runtime/runner/` |
| Evidence and certifier | Stores evidence, evaluates gates, recomputes the verdict, signs the certificate | `cli/src/evidence/`, `cli/src/certify/` |
| Setup (bootstrap) | Runs the project's build and tests, repairs its recipe, records a baseline and findings | `cli/src/bootstrap/` |
| Floor | Browser view per role over a deterministic projection of the event log | `cli/src/floor/`, `floor-client/` |
| Adapters | Every external system (tracker, git host, scanners, notifications) behind one contract each | `factory/adapters/` |

Every step appends to a validated event log; the floor is a deterministic
projection of it and holds no lifecycle state of its own. The words are in
[docs/concepts.md](docs/concepts.md); the mapping to the OpenAI Symphony
orchestration contract is in [docs/symphony-conformance.md](docs/symphony-conformance.md).

## What you get

- **Parallel work with dependencies.** Each ticket has its own workspace,
  branch, budget and evidence; a dependency-frontier scheduler starts a ticket
  when what it waits for is done, and a merge queue handles concurrent merges.
- **Provenance and signed certificates.** A record per attempt, and a
  certificate per change listing criteria, tests, gates, who inspected and
  under which policy. Verify one offline with `terafactory certify verify`.
- **A hash-chained audit trail.** `terafactory audit verify` detects
  tampering; `audit export` writes a run out for a SIEM.
- **Independent inspection.** Holdout tests the builder cannot read, and a
  test-integrity check that no test was removed.
- **Policy-gated certification.** Gates end `PASS`, `FAIL`, `INCONCLUSIVE` or
  `NOT_RUN`; policy decides what each means. A model reviewer is evidence,
  never the verdict.
- **Typed stops.** A HALT names one recovery: `resume`, `repair_environment`,
  `correct_input`, `change_policy` or `supersede_revision`. Nothing retries
  past it silently.
- **A floor with a view per role,** server-side authorization, and sign-in
  with OIDC, GitHub or local. Roles: Admin, Engineering Lead, Delivery Lead,
  Product Owner, Engineer, QA, Reviewer, Auditor, Executive, Stakeholder.
- **Trackers, git host, agents and runners:** see the table below.
- **Scanners as gates.** Adapters for gitleaks, Semgrep, Trivy, Snyk and
  Sonar run as certification gates when you require them.
- **Setup that proves the project.** `terafactory bootstrap` runs the
  project's build and tests, repairs its recipe and records a baseline.
- **Routing by evidence.** `harness: auto` chooses among the agents your
  policy lists from outcome telemetry; the Agents view shows the results.
- **Packs.** The format and loader for rules of your own, each rule an oracle
  that runs as a gate ([docs/packs.md](docs/packs.md)). This edition ships no
  ready-made pack.
- **Secrets stay in the environment.** Config names a variable, and logs and
  audit records are redacted before they are written.

## Works with your agent

Terafactory ships no coding agent. It talks to yours through a runner client
and gives each ticket a workspace, permission tiers and proof of the result.

| Agent | Client | What ran here |
|---|---|---|
| Claude Code | ACP (`cli/src/harness/acp-client.ts`) | Proven against the real agent. Reference ticket DEMO-1 certified and merged in one attempt (Claude Code 2.1.335) |
| Codex | app-server (`cli/src/harness/codex-client.ts`) | Proven against the real agent. DEMO-2 certified and merged in one attempt (Codex CLI 0.154.0) |
| OpenCode | ACP (same client, `opencode acp`) | DEMO-3 certified and merged on the second attempt (OpenCode 1.18.34). One manual run: there is no integration test for it yet, so it stays under "built, not claimed proven" in the table below |

Those three runs came from one session on one machine on 2026-12-16, each
agent on its own ticket of the account-free reference project: builder and
inspector were the same agent, the gates passed, and the certificate is signed.
They show that each agent can drive the loop, not how they compare: a ticket
each is no benchmark. The Agents view reads the same records:

![The Agents view: Claude Code, Codex and OpenCode with tickets certified, first-pass rate, cost and what each inspected](docs/images/floor-agents.png)

*The Agents view for that run. Codex's cost shows as not recorded: it reports
tokens, not dollars, until a rate card is set.*

A change's certificate lists its criteria, the tests that proved them and who
inspected it:

![A certified ticket: the acceptance criteria, the tests that proved each, and the inspection by a separate session](docs/images/floor-certificate.png)

*DEMO-1 as the floor shows it: both criteria proven by named tests with the
holdout passed, signed, with "Certified is not a release decision" stated.*

**Adding another agent.** An agent that speaks the Agent Client Protocol (ACP)
needs an entry in the ACP client's agent set and its launch command; one with
a Codex-style app-server needs a client of its own beside
`cli/src/harness/codex-client.ts`. Either implements the harness contract in
[`cli/src/harness/CONTRACT.md`](cli/src/harness/CONTRACT.md) and runs under the
same permission tiers, allowlist and redaction. Cline, Kimi Code and DSH are
wired this way and selectable in config; none is claimed proven.

## Quick start

Needs Node 20.6 or newer, git, and a coding agent you are signed in to
(Claude Code, Codex or OpenCode; OpenCode's free models need no sign-in).
Terafactory never signs in for you: the agent's own login is used, and a
missing one shows in Settings and `terafactory doctor` with the vendor's own
command (`claude auth login`, `codex login`). API keys are optional; see
[docs/credentials.md](docs/credentials.md). No tracker, git host or other
account.

### On your machine

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci
npm run build:floor:open
npm pack --ignore-scripts && npm install -g ./terafactory-*.tgz
```

No permission to write where npm's global packages go? Install into a prefix
you own instead of the last command:

```bash
npm install -g --prefix ~/.terafactory ./terafactory-*.tgz
export PATH="$HOME/.terafactory/bin:$PATH"
```

Then copy the reference project into its own repository and turn signing on:

```bash
cp -r examples/demo-spec ~/tera-demo && cd ~/tera-demo
git init -q -b main && git add -A && git commit -qm "reference project"
terafactory signing init --commit
terafactory doctor
terafactory floor            # http://127.0.0.1:7433, sign in as local-admin
```

What you should see (abridged; your key name and path differ):

```text
$ terafactory signing init --commit
Created signing key ~/.config/terafactory/keys/demo-ed25519 (private; stays outside the repository)
Keyring .terafactory-keyring.json: current key demo-<date> (added)
Committed the policy and keyring on main.
$ terafactory signing status
New certificates will be signed.
$ terafactory doctor
...
All checks passed.
Next: terafactory floor, or terafactory run --once.
```

Set `factory.harness` to `claude-code` or `codex` in `agentic.config.yaml`
and commit (with the default, `none`, the loop runs but builds nothing). On
the floor drag a ticket onto Planned and press Start the line, or run
`terafactory run --once`. A ticket takes a few minutes with a real agent.
When one is certified, verify it:

```bash
CERT=$(ls .terafactory/certificates/*/*.json | grep -v intoto | head -1)
terafactory certify verify "$CERT" --policy-ref main    # VERIFIED, signed by <key>
terafactory audit verify                                # every event chain intact
```

[docs/quickstart.md](docs/quickstart.md) walks this step by step, then your
own project, then stops and recovery.

### Your own project

From the root of an existing repository, on its default branch:

```bash
terafactory install                   # writes the project files; never edits an existing AGENTS.md
terafactory signing init --commit     # before the first ticket, so its certificate is signed
terafactory bootstrap run             # runs build and tests in a throwaway worktree, records the baseline
terafactory bootstrap findings        # what it could not fix, each with a proposed fix
terafactory doctor
terafactory floor
```

Three things to know, each explained in
[Part 2 of the quickstart](docs/quickstart.md#part-2-your-own-project):

- `--policy-ref` must be the repository's default branch (`main` or
  `master`). Certification reads policy and the signing keyring from there,
  never from the change under test.
- Bootstrap installs dependencies in its own worktree only. Your own checkout
  needs its own install before you run the project's tests there.
- Signing goes first: a certificate made before `terafactory signing init
  --commit` is unsigned and reports `NOT VERIFIED`.

On the local runner the project runs on your machine, so its toolchain (the
JDK and Maven, Ruby and Bundler, the Python or Go version) must be installed;
bootstrap reports a mismatch as a typed finding.

**What was run for this section.** On Node 22.23 the engine was built from a
clone, packed, and installed into a private prefix; the reference project was
copied, committed, signed (`signing init --commit`, `signing status`), checked
(`doctor`), and the floor started and answered. `run --once` and `audit verify`
ran with no agent chosen. A certificate from a real agent was not produced for
this README, so `certify verify` on one is documented from the quickstart, not
re-run here. The Team Server image was not built here either (it runs in CI).

### Team Server in Docker

One container serves the floor and the line to a team, with everything it
keeps on one volume. You build the image yourself from this repository.

```bash
npm ci && npm run image:build          # terafactory-server:local
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)
cd factory/server
docker compose -f compose.yaml -f compose.local.yaml up -d
docker compose logs terafactory | grep "setup code"
# open http://localhost:7433 and enter the setup code
```

For a team on a VM with TLS and a domain, see [docs/team-server.md](docs/team-server.md).

## Tested stacks

Seven runs on the local runner (worktrees on one machine) took a real project
through setup and then ticket by ticket. What each run showed is below; where
a cell says a thing was not proven, it was not. Detected means what setup
read from the repository's manifests; per-test report means setup can declare
a report for the stack's usual runner, so a criterion can name the test that
proves it (without one the criterion is judged by its whole check, or comes
back not assessed); holdout means the independent inspector's hidden tests.
Certified means the ticket's change was certified; self-certified means it
was certified on gate-level checks, with no independent inspection result
behind it.

| Stack | Project | Result | Detected | Per-test report | Holdout (independent inspection) | Toolchain notes |
|---|---|---|---|---|---|---|
| Greenfield JavaScript | a CSV-to-JSON tool (`csv2json`), built from a brief on the floor | 3 certified | Node, npm | vitest, jest and `node --test` (JUnit or JSON) | Gate-level checks only in the run; the tickets were self-certified. A holdout runner exists in code for these runners (vitest, jest, mocha, ava, `node --test`) but was not proven in this run | Node 20.6 or newer |
| Brownfield JavaScript | `p-map` | 3 certified (PM-1, PM-2, PM-5); PM-3 and PM-4 were halted on purpose | Node, npm; ava as the runner | None for ava: criteria are judged by the whole check | Gate-level checks only; self-certified. A holdout runner for ava exists in code but was not proven in these runs | A TypeScript project that tests with `node --test` needs Node 22.6 or newer |
| Python | `python-slugify` | Baseline 140/140 tests passing; 3 certified (PY-1, PY-2, PY-3) | pip or the lockfile's manager, pytest | `--junitxml` via pytest | pytest runner. PY-1 and PY-2: the hidden tests were `INCONCLUSIVE` and the tickets were self-certified. PY-3: certified with a signed certificate that verified | Installs run in a virtual environment outside the checkout, never the machine's Python; the project's Python version must be installed |
| Go | `go-humanize` | Baseline 89/89 tests passing; 2 certified | `go mod download`, `go vet`, `go test` | `go test -v` output (`go-test` format) | `go test` runner; hidden tests `PASS` on both | The `go` on the machine must meet `go.mod`'s version |
| Java (Maven) | `failsafe` | 2 certified (JV-1 self-certified, JV-2 inspected) | `mvn -B verify` (the wrapper when present) | Surefire and Failsafe JUnit XML, read by glob across modules | Maven Surefire runner (`-Dtest`); used for JV-2 | A JDK of the stated version and Maven must be installed (Maven had to be installed on the test machine); a missing one is a `toolchain_mismatch` finding. A second project, `vavr`, needs JDK 21 and was not completed |
| Ruby | `colorize` | 2 certified, both self-certified | Bundler, `rake` or rspec | None for minitest | None for minitest (a runner exists for rspec only): gate-level checks, no per-test report | Ruby of the stated version and Bundler must be installed |
| Polyglot | `p-map` and `python-slugify` in one repository | 2 certified (PM-1, PS-1); PM-1 self-certified | Two workspaces, each with its own install | As each stack above | As each stack above | Each workspace's checks run that workspace's install first |

Each certified change cost about $0.07 to $0.17 in model use.

Not proven by these runs, and so not claimed: the **sandbox path** (gVisor or
container runners with the egress proxy) was not exercised; every run was on
the host. These are single runs by the maintainer on one machine; they show
that the loop worked end to end on each stack, not how often it does. A stack
not in the table may work; nothing here says it does.

## Supported agents, trackers, git hosts and runners

**Proven** means the repository has an integration test that was run against
the real system (gated by environment variables under `tests/integration/`,
so CI does not run it). **Built** means the implementation and golden tests
exist but no run against the real system is claimed. **Not built** means it
is not in this repository.

| Area | Proven | Built, not claimed proven | Not built |
|---|---|---|---|
| Coding agents | Claude Code (ACP), Codex (app-server) | OpenCode (ACP; one reference ticket certified in a manual run, no integration test yet), Cline, Kimi Code, DSH (ACP, selectable in config) | An agent with neither an ACP nor an app-server interface |
| Trackers | GitHub Issues, Jira, `kanban.md` or none (account-free) | Linear | GitLab, Azure DevOps |
| Git hosts | GitHub | | GitLab, Bitbucket |
| Runners | Local worktree, Docker, Kubernetes | Fargate (golden tests only), GitHub Actions | |
| Signing | SSH keys (`ssh-keygen -Y`) | | |
| Scanners | | gitleaks, Semgrep, Trivy, Snyk, Sonar | |
| Notifications | | Slack, Discord, email | |
| Packs | | The loader and oracle gates (unit-tested) | A registry, install from npm or git |

Credentials for each: [docs/credentials.md](docs/credentials.md) and
[docs/connect-a-tracker.md](docs/connect-a-tracker.md). The adapter
contracts are under `factory/adapters/<category>/CONTRACT.md`.

## Guardrails, gates and packs

A gate is a named check whose result is `PASS`, `FAIL`, `INCONCLUSIVE` or
`NOT_RUN`; policy says what each means for certification. Your own rules go in
three places, from simplest to most capable.

**A project check**, one command whose exit code decides, required to certify:

```yaml
# agentic.config.yaml, read from the default branch
project:
  commands:
    lint: "npm run lint"
    test_unit:
      run: "npm test"
      report: { format: junit-xml, path: test-results.xml }   # criteria can name a test
certify:
  required_gates: [command.lint, command.test_unit]
  on_inconclusive: not_certified     # fail | not_certified
  on_not_run: not_certified
```

**A scanner as a gate**, from the adapters in `factory/adapters/security/`:

```yaml
security:
  secrets: gitleaks     # also: sast: semgrep, deps: trivy
certify:
  required_gates: [command.test_unit, security.secrets]
```

**A pack**, for a rule that needs a typed record, compares the change with its
base, or proves a named control. A pack is a folder with a `pack.yaml` and one
script per rule (an oracle), pinned from your config and read from the default
branch:

```yaml
packs:
  since-rule:
    version: 0.1.0
    source: path:local-packs/since-rule
certify:
  required_gates: [command.test_unit, pack.since-rule.since-tag]
```

The full manifest and an oracle are in [docs/packs.md](docs/packs.md). Runtime
rules (HALT codes, permission tiers, budgets) are in
[factory/guardrails.md](factory/guardrails.md).

## Configuration

Everything a project decides is in `agentic.config.yaml` (checks, policy,
limits, adapters) and `WORKFLOW.md` (the instruction to the agent). Secrets
are never in either: config names an environment variable.

| Where | What |
|---|---|
| `agentic.config.yaml` | Project profile, `factory.*` loop policy, `certify.*` policy, scanners, packs. Schema: `factory/schema/agentic.config.schema.yaml` |
| `WORKFLOW.md` | The standard work given to the builder, with tracker settings |
| `.env.example.tera` | The environment variables each adapter reads; copy to `.env` (git-ignored) |
| [docs/cli-reference.md](docs/cli-reference.md) | Every command, flag and exit code |
| [docs/credentials.md](docs/credentials.md) | Each credential, where to get it, the least it may do |
| [docs/connect-a-tracker.md](docs/connect-a-tracker.md) | Jira, Linear and GitHub Issues |

## Troubleshooting

The eight problems seen most in real runs; the full list, with every stop code,
is in [docs/troubleshooting.md](docs/troubleshooting.md).

| Symptom | Fix |
|---|---|
| `command not found` for `mvn`, `bundle`, `java`, or a `toolchain_mismatch` finding | The proof ran on this machine and the toolchain is missing or older than the project states. Install it (nvm, pyenv, rbenv, sdkman), or use a sandbox |
| `node: bad option: --experimental-strip-types` | Node is older than 22.6; use Node 22 |
| `certify verify` says `NOT VERIFIED` | The certificate is unsigned: run `terafactory signing init --commit` before the first ticket |
| Verify reads the wrong policy | `--policy-ref` must be the default branch (`main` or `master`) |
| `baseline_failing` in a monorepo | The base fails the same way before the change; read `terafactory bootstrap findings` for the failing step |
| Tests fail in your checkout but bootstrap passed | Bootstrap installs in its own worktree; install in your checkout |
| A criterion is `INCONCLUSIVE` with `passes_on_base` | It says something stays as it is: its test must be listed as a keep in `holdout/keeps.json` |
| A ticket stops `agent_signin` or `agent_limit` | Locally, sign in with the agent's own tool (`terafactory doctor` names the command), then `terafactory recover <unit> resume`; on a Team Server save its credential on Connections. See [docs/credentials.md](docs/credentials.md) |

## FAQ

Short answers on hosting, agents, safety, what `CERTIFIED` means, verifying a
certificate without Terafactory, adding checks and the licence are in
[docs/faq.md](docs/faq.md). Words are defined in [docs/concepts.md](docs/concepts.md).

## Known limitations

- **Per-test reports.** No report for a JavaScript project that tests with ava,
  or a Ruby project on minitest or rspec. A criterion naming one test of them
  is judged by its whole check or comes back not assessed. Adding a runner's
  report is a small change per runner but is not done.
- **Holdout tests by runner.** The inspector's hidden tests need a runner the
  stack's project already uses and that Terafactory knows (vitest, jest,
  mocha, ava, `node --test`, pytest, unittest, `go test`, Cargo, Maven,
  Gradle, rspec, PHPUnit, `dotnet test`). Runs on JavaScript and Ruby here
  were certified on gate-level checks only and labelled self-certified. Ruby
  on minitest has no hidden-test runner.
- **"Stays the same" criteria.** The inspector is told to write a
  characterization test and list it in `holdout/keeps.json`; a passing test it
  forgets to list is still `INCONCLUSIVE` (`passes_on_base`), never taken as
  a keep from the criterion's words alone. Deciding that automatically stays
  open because the words cannot tell "unchanged" from "changed, like before".
- **The sandbox path** (gVisor, container runners, egress proxy) was not
  exercised in the runs above. Fargate has golden tests only.
- **On a host runner** the project runs on your machine under your user.
  Python goes into a virtual environment outside the checkout; other
  ecosystems' caches (npm, Maven, Go modules, gems) are shared with your own.
- **Contributions.** [CLA.md](CLA.md) is accepted through the CLA Assistant
  check on a pull request, and that app is not enabled yet, so the agreement
  is not collected from anyone today; it will be before the first outside pull
  request is accepted. There is no DCO sign-off requirement.
- **`terafactory install` and BMad.** It also installs BMad, an optional skill
  framework the loop does not use. BMad's `tea` module is fetched from its
  registry; when that is unreachable the install warns with the cause, still
  writes the project files and exits 0. Retry with `terafactory install --only
  bmad`, leave it out with `terafactory install --skip bmad`, or run
  `terafactory init` for the project files alone.
- The package is not published to npm; you build it from a clone.

## Concepts

Floor, line, unit, builder, inspector, holdout test, gate, certificate,
policy, HALT and roles are defined in [docs/concepts.md](docs/concepts.md).
A two-week sprint, role by role, is in [docs/team-journey.md](docs/team-journey.md).

## Documentation

| Read | For |
|---|---|
| [docs/index.md](docs/index.md) | The map of everything below |
| [docs/quickstart.md](docs/quickstart.md) | From a clone to a first certified change |
| [docs/faq.md](docs/faq.md) | Short, honest answers |
| [docs/team-server.md](docs/team-server.md) | Running the Team Server |
| [docs/connect-a-tracker.md](docs/connect-a-tracker.md), [docs/credentials.md](docs/credentials.md), [docs/sign-in.md](docs/sign-in.md) | Connecting systems |
| [docs/packs.md](docs/packs.md) | Writing rules of your own |
| [docs/cli-reference.md](docs/cli-reference.md) | Every command |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Stops and their recoveries |
| [docs/symphony-conformance.md](docs/symphony-conformance.md) | Where it meets and departs from OpenAI Symphony |
| [docs/data-inventory.md](docs/data-inventory.md) | Every provenance and telemetry field |

## How it compares

- **A coding agent alone** gives you a change and a transcript. Terafactory
  adds what the agent cannot give itself: tests it never saw, a verdict
  computed from recorded evidence, a signed record per change and a typed
  stop when something is wrong. The agent still does the work. A small
  benchmark against the agent alone, with its limits stated, is in
  [docs/benchmarks/precision-v2.md](docs/benchmarks/precision-v2.md).
- **CI-only gates** check the commands you wrote, after the change exists.
  Terafactory runs those as gates too (CI check runs are read as evidence)
  and adds independent acceptance tests, policy read from a trusted ref, and
  a certificate anyone can verify without terafactory.
- It is not a coding agent, a tracker or a CI system. It sits between them.

## What Terafactory Enterprise adds

Terafactory Enterprise is the commercial edition, run as a service or under
a licence agreement. It adds what a company running many teams needs on top
of this core: multi-organization hosting with isolated tenants, regulatory
and vertical packs, and operated sandboxes, with support. The open
edition is complete on its own and is not a trial of it.

## Status

Proven against real systems: the loop with the Codex app-server and Claude
Code over ACP, GitHub and Jira intake, certification and signing, and the
local, Docker and Kubernetes runners (each has a credentialed integration
test under `tests/integration/`, gated by environment variables).

Not yet proven: the Fargate runner is built with golden tests only, and
adapters without a credentialed test are not claimed as supported. A pull
request certified outside the loop carries a thinner provenance record than
one the factory built. The Docker image build is verified on one machine
architecture at a time; the agent CLIs in it are pinned to the versions the
clients were tested against. The package is not published to npm; you build
it from a clone.

## Roadmap

Real next steps, in no promised order:

- Per-test reports and hidden-test runners for the stacks that lack them
  (ava, minitest) and a way to decide "stays the same" criteria without the
  inspector's declaration.
- Prove the sandbox runners (gVisor, container with the egress proxy) on the
  stacks in the table above, not only the host.
- Publish the package to npm.
- Prove more of the built adapters against real systems, moving them in the
  table above when they are.
- A documentation site built from `docs/`.

## More open-source projects

Other projects from the same maintainers. This table is generated from the
public repositories by `scripts/sync-projects.mjs` and refreshed weekly.

<!-- projects:start (written by scripts/sync-projects.mjs; edit the script, not the table) -->

| Project | What it is | Language |
|---|---|---|
| [agent-permission-packs](https://github.com/aiagentpro/agent-permission-packs) | Least-privilege permissions for AI agents, one ready-to-paste pack per tool. Tested packs for MCP servers, compiled to Claude Code, Codex, Cursor, Cedar and OPA. | Cedar |
| [awesome-writing-styles](https://github.com/aiagentpro/awesome-writing-styles) | Voice and tone rules for product writing: 30 WRITING.md style guides that Claude Code, Codex, Cursor and Copilot follow, plus public style guides, tools and reading. | TypeScript |
| [pharmaskills](https://github.com/aiagentpro/pharmaskills) | The tested engine for AI agents in pharma: skills, 115 MCP tools, live data and checkers. Raw EDC to validated SDTM, E2B(R3), PK and CSRs, computed by code and checked against the standard. | Python |
| [tokenhound](https://github.com/aiagentpro/tokenhound) | Secret scanner for leaked AI API keys (OpenAI, Anthropic, Gemini and more) in repos and coding agent files from Claude Code, Cursor and Codex. Checks which keys are live, prices the exposure, and blocks new leaks with hooks. | Go |

<!-- projects:end -->

## Community

- Questions and ideas: GitHub Discussions on the repository.
- Bugs and feature requests: GitHub Issues, using the templates.
- Help and what is supported: [SUPPORT.md](SUPPORT.md).
- Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) (also the
interface for coding agents working on this repository). How decisions are
made is in [GOVERNANCE.md](GOVERNANCE.md). Run `npm run ci` (type check, lint,
tests) before you open a pull request.

Contributor terms: outside contributions come under [CLA.md](CLA.md), accepted
through the CLA Assistant check on a pull request. That check is not enabled
yet, so nothing is collected today; it will be before the first outside pull
request is accepted.

## Security

Report vulnerabilities privately, never in a public issue, through the
Security tab's "Report a vulnerability"; the process and scope are in
[SECURITY.md](SECURITY.md). Terafactory keeps secrets in the
environment, redacts logs and audit records before they are written, runs
agents under permission tiers, and keeps routing and certification decisions
out of anything a change under test can edit.

## Support

[SUPPORT.md](SUPPORT.md) says where to ask and what is supported. This is an
alpha: support is best effort.

## Licensing

- **Open edition (this repository): Apache-2.0.** See [LICENSE](LICENSE) and
  [NOTICE](NOTICE); third-party components and their licences are in
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Terafactory Enterprise is separate and proprietary**, under its own
  agreement. Nothing in this repository grants rights to it.
- **Trademarks are not licensed.** The name "Terafactory" and its logo are
  not covered by Apache-2.0 (see NOTICE). You may say that your project works
  with Terafactory, but not suggest that it is Terafactory or is endorsed by
  it.
- **Contributions:** outside contributions come under [CLA.md](CLA.md), which
  is accepted through CLA Assistant once that app is enabled (it is not yet).
