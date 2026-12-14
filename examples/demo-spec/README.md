# demo-spec — the reference project

A small product (`PRD.md`: a local-first TODO sync engine), a TypeScript
scaffold with one tested module, three described tickets in `kanban.md`
(one Ready, two waiting in Backlog for the floor's drag and drop), each
with acceptance criteria written as `AC` lines that name the test proving
them (they show under Spec & ACs and in the QA view),
and rules that every change must pass install, type check and tests. It
needs no tracker or git-host account (`tracker: none`, `git_host: none`).

## The demo, end to end

This runs the engine on a maintainer's machine, from a checkout or the
packed tarball; customers use the hosted service and install nothing.
`npm run try` in a checkout does steps 1–4 for you. Needs Node 20+, git,
and a coding agent: Claude Code (over its ACP adapter, fetched by `npx`) or
Codex (`codex app-server`), signed in. With no sandbox here, the agent runs
under the per-call permission tiers.

```bash
# 1. Install the engine and copy the project into its own repository
npm i -g ./terafactory-terafactory-*.tgz   # the tarball `npm pack` made
cp -r examples/demo-spec ~/tera-demo && cd ~/tera-demo
git init -q -b main && git add -A && git commit -qm "reference project"

# 2. Choose the agent: set factory.harness to claude-code or codex in
#    agentic.config.yaml, then commit. WORKFLOW.md already names each
#    agent's command, so nothing else changes when you switch.

# 3. Turn signing on — key outside the repo, public key in the keyring
terafactory signing init --commit
terafactory signing status               # "New certificates will be signed."

# 4. Open the floor (another terminal) and sign in as operator
terafactory floor                        # http://127.0.0.1:7433

# 5. Hand it work: on the floor, drag DEMO-2 from Backlog onto Planned
#    (or press its Send to factory button). DEMO-1 is already Ready.

# 6. Run the factory: press Start the line on the floor, or in a terminal
terafactory run                          # a pass every 30 s until Ctrl-C (--once: one pass)
```

What happens per ticket: a worktree on branch `tera/<ticket>`, the agent
reads `WORKFLOW.md`, `AGENTS.md` and the ticket, writes code and tests, the
loop commits it, runs `npm install`, `npm run typecheck` and `npm test` with
the commands from `main`, feeds any failure back to the agent, certifies
and signs the result, and merges it into `main` (`auto_merge: true`, local
merge queue); the ticket's card moves to Done. Each ticket takes a few minutes with a real
agent.

## Check the proof

```bash
CERT=$(ls .terafactory/certificates/*/*.json | grep -v intoto | head -1)
terafactory certify verify "$CERT" --policy-ref main    # VERIFIED, signed by <key>
terafactory audit verify                                # every event chain intact
```

Tamper with it: change one character of the certificate and `certify
verify` reports `signature_invalid`; edit an evidence file under
`.terafactory/evidence/` and recompute with `terafactory certify --subject
tera/DEMO-1 --policy-ref main` — the record is thrown out and the verdict
is FAILED.

## Without an agent (CI)

With `factory.harness: none` (the committed default) the loop runs with no
agent: `terafactory run --once` takes DEMO-1 to `verifying`, runs no
checks and certifies nothing, because the none agent changes nothing; the
lesson in `AGENTS.memory.md` is `NOT_RUN`. Running it again skips the
tickets: intake is idempotent. The negative corpus lives in
`examples/seeded-failures/`.
