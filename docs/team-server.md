# Running a Team Server

The Team Server is Terafactory for a whole team: one container on one
machine, used from the browser. It runs the floor and the line for one or
more projects, with the coding agents' command-line programs installed in it
and everything it keeps on one data volume.

## What you need

- A machine with Docker Engine and the Compose plugin: 4 vCPU and 16 GB of
  memory for two or three tickets at a time, and 100 GB of disk for
  checkouts, worktrees and the agents' caches.
- For a team: a DNS name for the floor pointing at the machine, with ports
  80 and 443 open (Caddy obtains the TLS certificate).
- The clone URLs of the repositories the team will build in.
- A GitHub organization where you can create an OAuth app (for sign-in)
  and a GitHub App (for the server's own work), or another sign-in
  provider (`sign-in.md`).

## Build the image

There is no published image. From a checkout of this repository:

```bash
npm ci
npm run image:build        # terafactory-server:local
```

The build packs the release with its floor and installs it, with pinned
agent CLIs and scanners, into a Debian image. Set `TERA_IMAGE_REPO` and
`TERA_IMAGE_TAG` to name it differently, and `TERA_SERVER_IMAGE` when you
run it. To add the runtimes your project's checks need (Python, Go, a
database client), build `FROM` that image.

## Start it on one machine

```bash
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)   # keep it outside the machine's disk backups
cd factory/server
docker compose -f compose.yaml -f compose.local.yaml up -d
docker compose logs terafactory | grep "setup code"
```

The floor is on `http://localhost:7433`, reachable from this machine only.
The log prints the first sign-in:

```
First sign-in: open http://localhost:7433/auth/login and enter the setup code <code>
```

## Start it for a team

Copy `compose.yaml` and `Caddyfile` from `factory/server/` to a directory
on the VM, with the image built or loaded there, then:

```bash
export TERA_DOMAIN=factory.example.com
export TERA_CREDENTIALS_KEY=$(openssl rand -base64 32)
mkdir -p backups && sudo chown 1000:1000 backups
docker compose up -d
docker compose logs terafactory | grep "setup code"
```

Caddy serves `https://$TERA_DOMAIN` and passes the floor's event stream
through unbuffered. The container can be replaced at any time: everything
it keeps is on the `terafactory-data` volume. Upgrade by building a new
image and running `docker compose up -d`.

## Set it up in the browser

The first person signs in with the setup code as the first Admin and, on
**Set up this server**:

1. **Sign-in for the team.** Choose GitHub, Google Workspace, Microsoft
   Entra ID or Okta; the form shows each one's steps and the redirect URL
   to register (`https://<TERA_DOMAIN>/auth/callback`), and `sign-in.md`
   has them in full. The setup code stops working once sign-in is on.
2. **The GitHub App.** The server clones, pushes and opens pull requests as
   a GitHub App, never a person. Create one with repository permissions
   Contents, Pull requests, Checks, Issues and Commit statuses set to read
   and write, and Actions and Metadata to read; no webhook is needed.
   Install it on the repositories and enter the App ID, the installation ID
   and the private key. A machine user's token (`GH_TOKEN`) still works
   where an App cannot be created.
3. **A repository.** Add its clone URL. A repository without
   `agentic.config.yaml` opens on its setup screen, which reads its CI,
   proposes checks and policy, and opens the policy's pull request.
4. **Agent credentials.** Under **Connections**, for each agent choose an
   API key or a cloud account. Each is tested with its provider before it
   is saved, kept encrypted with `TERA_CREDENTIALS_KEY`, and given only to
   that agent's sessions. Claude Code and Codex refuse to start on a Team
   Server without one (Claude Code also runs when the server's own
   environment sets `ANTHROPIC_API_KEY` or a cloud switch); a person's
   sign-in to the server's CLI is not used. Using a vendor's subscription
   login in automated or shared use is governed by that vendor's terms, which
   you must check. See `credentials.md`.

Credentials are listed in `credentials.md`. Connect Jira or Linear with a
service account's token: tickets are assigned to that account and updated
by it, and every commit names the agent as its author.

## Several projects

List repositories in `/data/server.yaml` (or add them on **Connections**),
and set people and roles there once for all of them:

```yaml
identity:
  provider: github
  github: { client_id: Ov23li..., client_secret_env: TERA_GITHUB_OAUTH_SECRET, organizations: [acme] }
  membership: { source: git_host_teams, teams: [] }
projects:
  - { name: app, repo: https://github.com/acme/app.git }
  - { name: billing, repo: https://github.com/acme/billing.git }
max_concurrent: 4
```

## Sandboxes

The compose file mounts the host's Docker socket so each ticket's session
can run as a sibling container, mounting only its own folder of the data
volume. Set `DOCKER_GID` to the socket's group (`stat -c %g
/var/run/docker.sock`) if it is not 999. Anything that can reach that
socket controls the host's Docker: run the server on a machine of its own
and keep its floor behind your sign-in.

## Backups, logs and stopping

- Scheduled backups go to `/backups`, a host folder (`TERA_BACKUP_HOST_DIR`),
  not the data volume. `terafactory server backup` backs up now and
  `terafactory server restore <archive> --data <empty dir>` restores one
  and verifies every project's chains.
- Every log line is JSON, rotated by Docker (50 MB, five files).
- `docker compose stop` ends the line's pass and closes the floor within the
  30 second grace period. `down -v` also deletes the data volume.
