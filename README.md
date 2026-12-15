# terafactory

[![ci](https://github.com/aiagentpro/terafactory/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/aiagentpro/terafactory/actions/workflows/ci.yml)
[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.1.0--alpha.4-orange.svg)](package.json)
[![Node >=20.6](https://img.shields.io/badge/node-%3E%3D20.6-339933.svg)](package.json)

**An autonomous software factory you run yourself.** terafactory polls a
tracker (GitHub, Jira or Linear), gives each ticket its own workspace, runs
your coding agent (Claude Code, Codex) in it, publishes the change as a pull
request, and certifies it with evidence: typed gates, independent holdout
tests, a signed certificate and a provenance record for every attempt. A
floor in the browser shows the line, with a view per role.

![The floor: tickets by station, three certified, with the agent's first-pass rate and cost](docs/images/floor-board.png)

*The floor on a small CSV-to-JSON project the factory built, with three
stories certified: Backlog, Planned, Building, Testing, Certified. Local
sign-in, one machine.*

> **Alpha.** terafactory is pre-v1 (`0.1.0-alpha.4`). Read [Status](#status)
> for what has been proven against real systems and what has not.

## The problem

Coding agents now write code faster than people can review it, and when a
change lands nobody can say what was checked, by whom, or under which rules.
"The tests passed" is a claim in a chat transcript, not a record. The same
agent that wrote the change also wrote the tests that bless it.

terafactory keeps the agent's strengths and removes the honour system. The
agent owns the inner loop; terafactory decides what runs where, what proof a
change must carry, and whether it is certified. `CERTIFIED` is never
production approval, and certification fails closed: missing, stale,
tampered or policy-mismatched evidence is refused.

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
   `AGENTS.md` and the ticket. terafactory ships no agent.
4. The loop publishes through the git adapter, runs the project's checks, and
   feeds any failure back to the same session for the next attempt.
5. An inspector, a separate agent session, writes holdout tests from the
   acceptance criteria. The builder never reads them.
6. The certifier recomputes the verdict from recorded evidence under the
   policy on the default branch, never the policy of the change under test.
7. A certified change gets a signed certificate (an in-toto predicate) and
   merges, unless policy leaves merging to a person. Anything else stops with
   a typed HALT that names its recovery.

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

## Quick start

Needs Node 20.6 or newer, git, and a coding agent you are signed in to
(Claude Code or Codex). No tracker, git host or other account.

### On your machine

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci
npm run build:floor:open
npm pack --ignore-scripts && npm install -g ./terafactory-terafactory-*.tgz
```

No permission to write where npm's global packages go? Install into a prefix
you own instead of the last command:

```bash
npm install -g --prefix ~/.terafactory ./terafactory-terafactory-*.tgz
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

## Supported agents, trackers, git hosts and runners

**Proven** means the repository has an integration test that was run against
the real system (gated by environment variables under `tests/integration/`,
so CI does not run it). **Built** means the implementation and golden tests
exist but no run against the real system is claimed. **Not built** means it
is not in this repository.

| Area | Proven | Built, not claimed proven | Not built |
|---|---|---|---|
| Coding agents | Claude Code (ACP), Codex (app-server) | Cline, OpenCode, Kimi Code, DSH (ACP, selectable in config) | An agent with neither an ACP nor an app-server interface |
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

- **A coding agent alone** gives you a change and a transcript. terafactory
  adds what the agent cannot give itself: tests it never saw, a verdict
  computed from recorded evidence, a signed record per change and a typed
  stop when something is wrong. The agent still does the work. A small
  benchmark against the agent alone, with its limits stated, is in
  [docs/benchmarks/precision-v2.md](docs/benchmarks/precision-v2.md).
- **CI-only gates** check the commands you wrote, after the change exists.
  terafactory runs those as gates too (CI check runs are read as evidence)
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

- Publish the package to npm.
- Prove more language stacks, and more of the built adapters against real
  systems, moving them in the table above when they are.
- A documentation site built from `docs/`.

## Community

- Questions and ideas: GitHub Discussions on the repository.
- Bugs and feature requests: GitHub Issues, using the templates.
- Help and what is supported: [SUPPORT.md](SUPPORT.md).
- Vulnerabilities: privately, as [SECURITY.md](SECURITY.md) describes, never
  in a public issue.
- Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) (also the
interface for coding agents working on this repository). Outside
contributions come under the agreement in [CLA.md](CLA.md). How decisions
are made is in [GOVERNANCE.md](GOVERNANCE.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE); third-party
components are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Trademarks

The name "terafactory" and its logo are not licensed under Apache-2.0: the
licence grants no right to use them (see NOTICE). You may say that your
project works with terafactory, but not suggest that it is terafactory or
is endorsed by it.
