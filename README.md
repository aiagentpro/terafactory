# terafactory

terafactory is an autonomous software factory you run yourself. It polls a
tracker (GitHub, Jira or Linear), gives each ticket its own workspace, runs
your coding agent (Codex, Claude Code) in it, publishes the change as a pull
request, and certifies it with evidence: typed gates, a signed certificate,
and a provenance record for every attempt. A floor in the browser shows the
line, with a view per role.

The coding agent owns the inner loop. terafactory decides what runs where,
what proof a change must carry, and whether it is certified. `CERTIFIED` is
never production approval, and certification fails closed. Anyone can verify
a certificate offline, without terafactory, against the published protocol.

## Quick start: on your machine

Needs Node 20.6 or newer, git, and a coding agent you are signed in to
(Claude Code or Codex). No tracker, git host or other account.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci
npm run build:floor:open
npm pack --ignore-scripts && npm install -g ./terafactory-terafactory-*.tgz

cp -r examples/demo-spec ~/tera-demo && cd ~/tera-demo
git init -q -b main && git add -A && git commit -qm "reference project"
terafactory signing init --commit
terafactory floor            # http://127.0.0.1:7433
```

Set `factory.harness` to `claude-code` or `codex` in `agentic.config.yaml`,
drag a ticket onto Planned on the floor and press Start the line (or run
`terafactory run`). `docs/quickstart.md` walks it step by step through to a
verified certificate.

## Quick start: Team Server in Docker

One container serves the floor and the line to a team; everything it keeps
is on one volume. You build the image yourself from this repository.

```bash
npm ci && npm run image:build          # terafactory-server:local
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)
cd factory/server
docker compose -f compose.yaml -f compose.local.yaml up -d
docker compose logs terafactory | grep "setup code"
# open http://localhost:7433 and enter the setup code
```

For a team on a VM, TLS and a domain, see `docs/team-server.md`.

## What is in the open edition

- The loop: tracker poll, workspace per ticket, Codex app-server and ACP
  agents under permission tiers, publish through a git adapter, CI and
  review feedback, merge queue, typed stops and recovery.
- Proof: evidence store, four-outcome gates, trusted-policy resolver, the
  certifier, in-toto certificates, signing, a hash-chained audit trail and
  per-attempt provenance.
- The floor: event log, deterministic read model, a view per role with
  server-side authorization, and sign-in with OIDC, GitHub or local.
- Adapters for trackers, git hosts, scanners, tests, notifications and
  secrets; local, Docker and Kubernetes runners; the Team Server image.
- The pack format and its loader, and `examples/demo-spec`, an account-free
  reference project.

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
clients were tested against.

## Contributing

Read `CONTRIBUTING.md`. Outside contributions come under the agreement in
`CLA.md`. Report vulnerabilities as `SECURITY.md` describes.

## Licence

Apache-2.0. See `LICENSE` and `NOTICE`. The name terafactory is a trademark
of its owner; the licence grants no right to use it.
