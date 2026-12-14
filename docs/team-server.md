# Running a Team Server

The Team Server is terafactory for a whole team: one container on one
virtual machine, used from the browser. It runs the floor and the line for
one project, with the coding agents' command-line programs installed in it
and everything it keeps on one data volume. How it works:
`docs/design.md` §11.10. Why it exists: ADR-077 and `docs/saas-prd.md` §11.

This guide is for terafactory's own operators, who run each server for a
customer (ADR-096): no customer runs it. The hosted platform's own runbook
is `docs/platform-runbook.md`.

## What you need

- A Linux VM with Docker Engine and the Compose plugin: 4 vCPU and 16 GB of
  memory for two or three tickets at a time; 100 GB of disk for the
  checkout, worktrees and the agents' caches.
- A DNS name for the floor pointing at the VM, with ports 80 and 443 open
  (Caddy obtains the TLS certificate).
- Access to the private image `ghcr.io/terafactory/team-server`
  (`docker login ghcr.io` with an operator's token).
- The clone URLs of the repositories the team will build in.
- A GitHub organization where you can create an OAuth app (for sign-in)
  and a GitHub App (for the server's own work).

## Start it

Copy `compose.yaml` and `Caddyfile` from `factory/server/` in the release
to a directory on the VM, then:

```bash
export TERA_SERVER_IMAGE=ghcr.io/terafactory/team-server:<version>
export TERA_DOMAIN=factory.example.com
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)   # keep it in your secret manager, not only on the VM
mkdir -p backups && sudo chown 1000:1000 backups
docker compose up -d
docker compose logs terafactory | grep "setup code"
```

The log prints the first sign-in:

```
First sign-in: open https://factory.example.com/auth/login and enter the setup code 3f9c0a17e2-...
```

Everything after this happens in the browser. In short, the first person signs in with that code as
the first Admin and, on **Set up this server**:

1. **Sign-in for the team.** Choose GitHub, Google Workspace, Microsoft
   Entra ID or Okta; the form shows each one's steps and the redirect URL
   to register (`https://<TERA_DOMAIN>/auth/callback`), and
   `docs/sign-in.md` has them in full. GitHub and one of the others can be
   on together, people choosing either, the same person by their verified
   email. The setup code stops working once sign-in is on. With GitHub,
   organization owners come in as Admin and Engineering Lead until GitHub
   teams are mapped; with an identity provider, you are listed as the first
   Admin by the email you enter. On **Access & roles**, map GitHub teams
   and identity-provider groups to roles (for example `acme/platform` to
   Engineering Lead and Engineer, the Google group
   `product-owners@acme.test` to Product Owner). Someone who leaves a mapped
   team or group, or is disabled at the provider, loses access within a
   minute.
2. **The GitHub App.** The server clones, pushes and opens pull requests as
   a GitHub App, never a person. Create one (Settings → Developer settings
   → GitHub Apps) with repository permissions Contents, Pull requests,
   Checks, Issues and Commit statuses set to read and write, and Actions
   and Metadata to read; no webhook is needed. Generate a private key,
   install the App on the repositories, and enter the App ID, the
   installation ID (the number at the end of the installation's settings
   URL) and the key. The server mints a token with them before it keeps
   them.
3. **A repository.** Add its clone URL. A repository without
   `agentic.config.yaml` opens on its setup screen, which reads its CI,
   proposes checks, services and policy, and opens the policy's pull
   request to the default branch. Once set up, the project's floor and
   line start.

The sign-in app's client secret and the App's key are kept encrypted on the
volume with `TERA_CREDENTIALS_KEY` and put in the server's environment at
each start; `server.yaml` names them only. You may set them in the compose
environment instead (`TERA_GITHUB_OAUTH_SECRET`, `GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_PATH` with the `.pem`
mounted read-only); a variable set there wins over one saved in the
browser. `TERA_SERVER_REPO` still adds one repository at start.

A machine user's token (`GH_TOKEN`) still works where an App cannot be
created.

Connect Jira or Linear with a **service account's** API token, and set
terafactory's account on Connections to that account: tickets are assigned
to it and updated by it. Every commit still names the agent as its author
and the person who sent the ticket in a `Tera-Requested-By` trailer.

The agents run on the company's own model-provider credentials, never one
person's plan acting for the team (`docs/saas-prd.md` §6.2). Sign in to the
floor and open **Connections → Agent credentials**: for each agent choose an
API key or a cloud account (Amazon Bedrock, Google Vertex AI or Microsoft
Foundry for Claude Code; OpenAI or Azure OpenAI for Codex; Anthropic,
OpenAI, OpenRouter, Moonshot or Ollama Cloud for OpenCode). Each is tested with its
provider before it is saved, kept encrypted with `TERA_CREDENTIALS_KEY`,
and given only to that agent's sessions. An optional monthly limit hands an
agent's tickets to the next agent in `factory.fallback` once its spend this
month reaches it. On a Team Server, Claude Code and Codex refuse to start
without one.

## Several projects

One server serves several repositories. List them in `/data/server.yaml`
(or add them on **Connections → Projects**), and set people and roles
there once for all of them:

```yaml
identity:
  provider: github
  github: { client_id: Ov23li..., client_secret_env: TERA_GITHUB_OAUTH_SECRET, organizations: [acme] }
  membership: { source: git_host_teams, teams: [] }
projects:
  - { name: app, repo: https://github.com/acme/app.git }
  - { name: billing, repo: https://github.com/acme/billing.git, team: payments }
max_concurrent: 4
```

Each project keeps its own policy in its repository, its own line and
history. A project with a `team` opens only to that team's members. People
switch projects from the sidebar. `max_concurrent` caps the units building
at once across all projects.

## Sandboxes

Each ticket's agent sessions and checks run in containers of their own,
next to the server on the VM's Docker. Give the server the session image
(the Team Server image itself works: it has the agent programs) and its
limits in `/data/server.yaml` (each agent's own credential from Connections is passed to its sessions by itself):

```yaml
sandbox:
  image: ghcr.io/terafactory/team-server@sha256:<digest>
  proxy_image: ghcr.io/terafactory/team-server@sha256:<digest>
  egress: [api.anthropic.com, api.openai.com, github.com, "*.github.com", registry.npmjs.org, pypi.org, files.pythonhosted.org]
  cpus: 2
  memory: 4g
  pids_limit: 1024
  cache: true
```

Compose mounts the VM's Docker socket for this; set `DOCKER_GID` to the
socket's group (`stat -c %g /var/run/docker.sock`). Each check's services
(a database, a cache) are its own, and removed when the ticket's pass ends,
also after a crash.

## Many companies on one host (cells)

Hosted terafactory serves several companies from one host, each in a cell
of its own (ADR-079): its own Team Server container with its own Docker
engine, volume, key and network. Cells need the Sysbox runtime on the host:

```bash
sudo factory/server/host/install-sysbox.sh            # refuses while containers run
sudo factory/server/host/install-sysbox.sh --stop-containers
docker info --format '{{json .Runtimes}}'              # lists sysbox-runc
```

Installing Sysbox restarts Docker, so plan it for a quiet moment. Build the
cell image from the released server image:

```bash
docker build -f factory/server/cell.Dockerfile \
  --build-arg SERVER_IMAGE=ghcr.io/terafactory/team-server@sha256:<digest> \
  -t terafactory-cell:<version> factory/server
```

Run each cell with `--runtime sysbox-runc`, its own network and its own
volume, and never mount `/var/run/docker.sock`. A cell started without
Sysbox refuses to start (`cell.not_isolated`). Set `sandbox.image` in the
cell's `server.yaml`; its sessions and services run on the cell's own
engine. The control plane that creates cells, the front door and keys per
company are to .

## Secrets for checks

Values a project's checks need (a test database password, an API stub key)
are added on **Settings → Secrets for checks**, kept encrypted and never
shown again. A check reads one only when its command names it:

```yaml
project:
  commands:
    backend: { run: "pytest", secrets: [TEST_DB_PASSWORD] }
```

Settings lists the secrets your CI reads that are not set yet.

## Notifications

Each person chooses how they are told, from their name in the sidebar: a
Slack direct message (set `SLACK_BOT_TOKEN` for the server) or an email
(set `SMTP_URL`, `SMTP_FROM` and, if needed, `SMTP_USER` and
`SMTP_PASSWORD`), and which events their roles are told about.

## Check it

- `https://<TERA_DOMAIN>/healthz` answers `{"ok":true}` while the floor runs.
- Signed in, `https://<TERA_DOMAIN>/api/health` shows the floor's version,
  whether the line is running, each agent's version and readiness, and
  whether a Docker daemon is reachable for sandboxes.
- `docker compose exec -w /data/repos/<name> terafactory terafactory doctor`
  runs the same checks as on a laptop.

## Restarts and replacement

Everything the server keeps is on the `terafactory-data` volume: the
checkout, its events, runs, evidence and halt log, the project's `.env`,
and the sign-ins. Replacing the container loses nothing. Docker restarts
the container if it fails (`restart: unless-stopped`). On each start the
line starts again unless a person stopped it on the floor; a ticket the old
container left in the middle of a station halts `stalled` and is recovered
from the floor as usual. While the server runs, it checks every minute and
starts again any line whose process has gone.

## Monitoring and alerts

Every log line the server writes is JSON. The compose file rotates them
(`json-file`, five files of 50 MB). To ship them to your log service,
replace the `logging` block with that service's Docker driver (`syslog`,
`fluentd`, `awslogs`, `gcplogs`) and its options.

The server tells people, on the channel each chose on their profile:

| What | Who |
|---|---|
| A line backing off after a failed pass, or with no pass for three of its intervals | Engineering and Delivery Leads (`line_stopped`) |
| A pass failing for the tracker, git host, a credential or a connection | Admins (`connection_failed`) |
| A line the server cannot start again, or a backup that fails | Admins (`server_failing`) |

Each person is told once while the problem lasts, and again if it clears
and comes back. Each finding is also a `server.*` log line, so an alert
rule in your log service can catch the same events.

## Backups and restore

The server backs up its volume every 24 hours and keeps seven archives.
The compose file writes them to `./backups` on the host
(`TERA_BACKUP_HOST_DIR` moves it), not to the data volume, so losing one
does not lose the other. The folder must be writable by the container's
user: `mkdir -p backups && sudo chown 1000:1000 backups`. Copy it off the
VM too (a bucket sync, the VM's own backups).

Change the schedule in `/data/server.yaml`:

```yaml
backup:
  every_hours: 6
  keep: 28
  dir: /backups        # an absolute path in the container
```

An archive holds server.yaml, the sealed stores, and every project's
checkout with its events, runs, evidence, halt log and memory. It leaves
out worktrees and caches; git and the package managers make those again.
It holds no agent credential in the clear: they are sealed under
`TERA_CREDENTIALS_KEY`, which is kept outside the VM, so keep that key
somewhere safe too. A backup is kept only after a restore of it into a
scratch folder verifies every project's audit chains.
`backups/backups.jsonl` records each one.

Back up now:

```bash
docker compose exec terafactory terafactory server backup
```

Restore when the volume is lost or damaged, into a new, empty volume, then
start the server on it. Remove a damaged volume only once you have the
archive you will restore:

```bash
docker compose down
docker volume rm terafactory-data
docker volume create terafactory-data
docker run --rm -v terafactory-data:/data -v "$PWD/backups":/backups --user 1000:1000 \
  "$TERA_SERVER_IMAGE" terafactory server restore /backups/terafactory-<time>.tar.gz --data /data
docker compose up -d
```

The restore refuses a volume that is not empty, and an archive whose
chains do not verify.

## Upgrade and roll back

1. Back up the volume:
   ```bash
   docker compose exec terafactory terafactory server backup
   ```
2. Set `TERA_SERVER_IMAGE` to the new tag and run `docker compose up -d`.
   The server migrates the volume forward if the release notes say its
   layout changed (`/data/server.json` records the layout and the images
   that started on it).
3. To roll back, set the previous tag. If the newer image migrated the
   volume, the older one refuses it (`server.volume_newer`). Restore the
   backup from step 1 first, as in "Backups and restore", with the previous
   image.

## Runtimes for your checks

The image carries git, Python 3, make and Node 22. If the project's checks
need anything else (Go, a JDK, a database client), build a derived image:

```dockerfile
FROM ghcr.io/terafactory/team-server:<version>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends golang-go && rm -rf /var/lib/apt/lists/*
USER node
```

and point `TERA_SERVER_IMAGE` at it.

## What is not here yet

The Google Workspace, Microsoft Entra ID and Okta presets are tested with
a test identity provider and recorded answers. Google's and Microsoft's
issuer formats have been checked against their real discovery documents.
None of the three has yet signed a real person in; their credentialed
tests (`tests/integration/oidc-presets.test.ts`) run once test tenants are
set up. SAML is not offered: all three speak OIDC.
