# Quickstart

From a clone to a first certified change on your own machine, then the
same on a Docker Team Server. terafactory is software you run yourself:
nothing here needs an account with terafactory.

## Before you start

- Node 20.6 or newer, npm and git.
- A coding agent you are signed in to: Claude Code (run over its ACP
  adapter, fetched by `npx`) or Codex (`codex app-server`). The agent runs
  on your own subscription or API key; terafactory resells no model usage.
- Docker, only for the Team Server in the second half.

## Part 1: run the reference project locally

### 1. Build and install the engine

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci
npm run build:floor:open                # the floor's browser bundle
npm pack --ignore-scripts               # writes terafactory-terafactory-<version>.tgz
npm install -g ./terafactory-terafactory-*.tgz
terafactory --help
```

To work on terafactory itself, `npm link` from the checkout instead of
installing the tarball, and read `CONTRIBUTING.md`.

### 2. Copy the reference project into its own repository

`examples/demo-spec` is a small TypeScript project with three described
tickets and rules that every change must pass install, type check and
tests. It needs no tracker or git host (`tracker: none`, `git_host: none`).

```bash
cp -r examples/demo-spec ~/tera-demo && cd ~/tera-demo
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
terafactory floor                       # http://127.0.0.1:7433, sign in as operator
```

On the floor, drag DEMO-2 from Backlog onto Planned (DEMO-1 is already
Ready) and press Start the line. Or, in a terminal, `terafactory run` makes
a pass every 30 seconds until Ctrl-C; `terafactory run --once` makes one.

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

## Part 2: the Team Server in Docker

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
